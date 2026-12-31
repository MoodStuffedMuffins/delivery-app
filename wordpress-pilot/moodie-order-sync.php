<?php
/**
 * Plugin Name: Moodie Order Sync — Connection Pilot
 * Description: Private Google Sheets connection, eligibility preview, optional scheduled local test-order snapshots, and controlled one-shot automatic local test fulfillment.
 * Version: 0.6.0
 * Requires PHP: 7.4
 * Requires Plugins: woocommerce
 * Author: Mood Stuffed Muffins
 */
defined('ABSPATH') || exit;

function moodie_sync_pilot_options() {
    $o = get_option('moodie_sync_pilot_config', array());
    return is_array($o) ? $o : array();
}
function moodie_sync_pilot_b64($s) {
    return rtrim(strtr(base64_encode($s), '+/', '-_'), '=');
}
function moodie_sync_pilot_token($path,$readonly=false) {
    $p = realpath($path);
    if (!$p || !is_file($p) || !is_readable($p) || filesize($p) > 65536) {
        throw new RuntimeException('Credentials file not found or unreadable by PHP.');
    }
    foreach (array(ABSPATH, $_SERVER['DOCUMENT_ROOT'] ?? '') as $root) {
        if (!$root) continue;
        $base = realpath($root);
        if ($base && ($p === $base || strpos($p, rtrim($base, DIRECTORY_SEPARATOR) . DIRECTORY_SEPARATOR) === 0)) {
            throw new RuntimeException('Store the credentials outside the public website directory.');
        }
    }
    if ((fileperms($p) & 0077) !== 0) throw new RuntimeException('Set credentials file permissions to 600.');
    $c = json_decode(file_get_contents($p), true);
    if (!is_array($c) || ($c['type'] ?? '') !== 'service_account' ||
        !is_email($c['client_email'] ?? '') || empty($c['private_key']) || !function_exists('openssl_sign')) {
        throw new RuntimeException('A valid service account JSON file and PHP OpenSSL are required.');
    }
    $now = time();
    $header = moodie_sync_pilot_b64(wp_json_encode(array('alg'=>'RS256','typ'=>'JWT')));
    $claims = moodie_sync_pilot_b64(wp_json_encode(array(
        'iss'=>$c['client_email'], 'scope'=>$readonly?'https://www.googleapis.com/auth/spreadsheets.readonly':'https://www.googleapis.com/auth/spreadsheets',
        'aud'=>'https://oauth2.googleapis.com/token', 'iat'=>$now, 'exp'=>$now+300
    )));
    $input = $header . '.' . $claims;
    $sig = '';
    if (!openssl_sign($input, $sig, $c['private_key'], OPENSSL_ALGO_SHA256)) {
        throw new RuntimeException('Could not sign the Google authorization request.');
    }
    unset($c);
    $r = wp_safe_remote_post('https://oauth2.googleapis.com/token', array(
        'timeout'=>20, 'redirection'=>0, 'sslverify'=>true,
        'body'=>array('grant_type'=>'urn:ietf:params:oauth:grant-type:jwt-bearer',
            'assertion'=>$input.'.'.moodie_sync_pilot_b64($sig))
    ));
    if (is_wp_error($r)) throw new RuntimeException('Could not reach the Google authentication service.');
    $status = wp_remote_retrieve_response_code($r);
    $json = json_decode(wp_remote_retrieve_body($r), true);
    if ($status !== 200 || !is_array($json) || empty($json['access_token'])) {
        throw new RuntimeException('Google authentication failed (HTTP '.(int)$status.').');
    }
    return $json['access_token'];
}
function moodie_sync_pilot_req($id,$token,$method,$suffix,$data=null) {
    if (!preg_match('/^[A-Za-z0-9_-]{15,150}$/D',$id)) throw new RuntimeException('Invalid spreadsheet ID.');
    $args=array('method'=>$method,'timeout'=>20,'redirection'=>0,'sslverify'=>true,
        'headers'=>array('Authorization'=>'Bearer '.$token, 'Content-Type'=>'application/json'));
    if ($data !== null) $args['body']=wp_json_encode($data);
    $r=wp_safe_remote_request('https://sheets.googleapis.com/v4/spreadsheets/'.rawurlencode($id).$suffix,$args);
    if (is_wp_error($r)) throw new RuntimeException('Could not reach Google Sheets.');
    $status=wp_remote_retrieve_response_code($r);
    $json=json_decode(wp_remote_retrieve_body($r),true);
    if ($status<200 || $status>=300 || !is_array($json)) {
        throw new RuntimeException('Google Sheets request failed (HTTP '.(int)$status.'). Check API and spreadsheet sharing.');
    }
    return $json;
}
function moodie_sync_pilot_probe($o) {
    $id=(string)($o['sheet_id']??'');
    $token=moodie_sync_pilot_token((string)($o['key_path']??''));
    $meta=moodie_sync_pilot_req($id,$token,'GET','?fields=spreadsheetId,sheets(properties(sheetId,title))');
    $found=false;
    foreach (($meta['sheets']??array()) as $sheet) {
        if (($sheet['properties']['title']??'') === 'Sync Test') { $found=true; break; }
    }
    if (!$found) moodie_sync_pilot_req($id,$token,'POST',':batchUpdate',array(
        'requests'=>array(array('addSheet'=>array('properties'=>array('title'=>'Sync Test'))))
    ));
    $range=rawurlencode("'Sync Test'!A1:C2");
    $expected=array(array('Connection','Mode','Last verified UTC'),array('Connected','Synthetic test only',gmdate('Y-m-d H:i:s')));
    moodie_sync_pilot_req($id,$token,'PUT','/values/'.$range.'?valueInputOption=RAW',array('values'=>$expected));
    $read=moodie_sync_pilot_req($id,$token,'GET','/values/'.$range);
    if (($read['values']??array()) !== $expected) throw new RuntimeException('Test cells did not match. Verify Sync Test tab.');
}
function moodie_sync_pilot_rows($cycle) {
    if (!function_exists('mo_ops_table') || !function_exists('mo_ops_valid_date') ||
        !function_exists('mo_ops_order_qty') || !function_exists('wc_get_order')) {
        throw new RuntimeException('Activate WooCommerce and Moodie Operations 1.0.2 first.');
    }
    if (!mo_ops_valid_date($cycle)) throw new RuntimeException('Choose a valid cutoff Tuesday.');
    global $wpdb;
    $table=mo_ops_table();
    $rows=$wpdb->get_results($wpdb->prepare("SELECT order_id,quantity,state FROM $table WHERE cycle=%s ORDER BY order_id ASC",$cycle),ARRAY_A);
    if ($wpdb->last_error || !is_array($rows)) throw new RuntimeException('Unable to read the selected cycle.');
    return $rows;
}
function moodie_sync_pilot_classify($row,$order,$cycle) {
    if (!$order) return 'review';
    if ($row['state']!=='held' || $order->get_status()!=='processing' || !$order->is_paid()) return 'excluded';
    if (!$order->get_date_paid() || $order->get_meta('_mo_ops_attention') ||
        (string)$order->get_meta('_mo_ops_cycle')!==$cycle ||
        mo_ops_order_qty($order)!==(int)$row['quantity'] || (int)$row['quantity']<1 ||
        (float)$order->get_total_refunded()>0 ||
        !$order->get_shipping_address_1() || !$order->get_shipping_city() ||
        !$order->get_shipping_state() || !$order->get_shipping_postcode()) return 'review';
    return 'eligible';
}
function moodie_sync_pilot_preview($cycle) {
    $counts=array('eligible_orders'=>0,'eligible_duos'=>0,'excluded'=>0,'review'=>0);
    foreach (moodie_sync_pilot_rows($cycle) as $row) {
        $order=wc_get_order($row['order_id']);
        $status=moodie_sync_pilot_classify($row,$order,$cycle);
        if ($status!=='eligible') { $counts[$status]++; continue; }
        $counts['eligible_orders']++; $counts['eligible_duos']+=(int)$row['quantity'];
    }
    return $counts;
}
function moodie_sync_pilot_local() {
    return wp_parse_url(home_url(),PHP_URL_HOST)==='mood-stuffed-muffins.local';
}
function moodie_sync_pilot_test_ids($input) {
    if (!is_string($input) || strlen($input)>1200 || !preg_match('/^[1-9][0-9]{0,9}(?: *, *[1-9][0-9]{0,9})*$/D',trim($input))) {
        throw new RuntimeException('Enter test order IDs separated by commas (without #).');
    }
    $ids=array_values(array_unique(array_map('intval',explode(',',trim($input)))));
    if (count($ids)>100) throw new RuntimeException('Maximum 100 explicitly selected test orders.');
    sort($ids,SORT_NUMERIC);
    return $ids;
}
function moodie_sync_pilot_test_values($cycle,$ids,$strict=true) {
    if (!moodie_sync_pilot_local()) throw new RuntimeException('Test export is restricted to the local Moodie site.');
    $values=array(array('Mode','Cutoff Tuesday','Order ID','DUOs','Street Address','Address 2','City','State','ZIP Code','Country'));
    $found=array();
    foreach (moodie_sync_pilot_rows($cycle) as $row) {
        $id=(int)$row['order_id'];
        if (!in_array($id,$ids,true)) continue;
        $order=wc_get_order($id);
        if (moodie_sync_pilot_classify($row,$order,$cycle)!=='eligible' ||
            $order->get_payment_method_title()!=='Test Payment' ||
            !$order->get_payment_method() || !$order->get_shipping_country()) {
            if ($strict) throw new RuntimeException('Selected order #'.$id.' is not an eligible local Test Payment order. Nothing exported.');
            continue;
        }
        $found[]=$id;
        $values[]=array('TEST ONLY',$cycle,(string)$id,(int)$row['quantity'],
            (string)$order->get_shipping_address_1(),(string)$order->get_shipping_address_2(),
            (string)$order->get_shipping_city(),(string)$order->get_shipping_state(),
            (string)$order->get_shipping_postcode(),(string)$order->get_shipping_country());
    }
    if ($strict && count($found)!==count($ids)) throw new RuntimeException('One or more selected test orders are not in this cycle. Nothing exported.');
    return $values;
}
function moodie_sync_pilot_export_test($o,$ids,$strict=true) {
    $values=moodie_sync_pilot_test_values($o['cycle'],$ids,$strict);
    $id=$o['sheet_id'];
    $title='Pilot Orders '.$o['cycle'];
    $range=rawurlencode("'".$title."'!A1:J101");
    $token=moodie_sync_pilot_token($o['key_path']);
    $meta=moodie_sync_pilot_req($id,$token,'GET','?fields=spreadsheetId,sheets(properties(sheetId,title,gridProperties(rowCount,columnCount)))');
    $found=false;
    $existing=array();
    foreach (($meta['sheets']??array()) as $sheet) {
        $prop=$sheet['properties']??array();
        if (($prop['title']??'')!==$title) continue;
        $found=true;
        if (($prop['gridProperties']['rowCount']??0)!==101 || ($prop['gridProperties']['columnCount']??0)!==10) {
            throw new RuntimeException('Pilot tab has unexpected dimensions. Do not overwrite it; inspect the spreadsheet.');
        }
        $old=moodie_sync_pilot_req($id,$token,'GET','/values/'.$range.'?valueRenderOption=UNFORMATTED_VALUE');
        $existing=$old['values']??array();
        if ($existing && $existing[0]!==$values[0]) throw new RuntimeException('Pilot tab has unexpected headers. Nothing overwritten.');
        foreach (array_slice($existing,1) as $line) {
            if (($line[0]??'')!=='TEST ONLY' || ($line[1]??'')!==$o['cycle']) {
                throw new RuntimeException('Pilot tab contains unexpected data. Nothing overwritten.');
            }
        }
        break;
    }
    if (!$found) moodie_sync_pilot_req($id,$token,'POST',':batchUpdate',array(
        'requests'=>array(array('addSheet'=>array('properties'=>array('title'=>$title,
            'gridProperties'=>array('rowCount'=>101,'columnCount'=>10,'frozenRowCount'=>1)))))
    ));
    // Recheck eligibility immediately before writing. Do not send stale order data.
    if (moodie_sync_pilot_test_values($o['cycle'],$ids,$strict)!==$values) throw new RuntimeException('Selected test orders changed. Retry the preview.');
    // An unchanged, read-verified snapshot does not need another write.
    if ($found && $existing===$values) return count($values)-1;
    // Replace the entire bounded snapshot in one RAW write; empty strings remove old rows.
    $padded=array_pad($values,101,array_fill(0,10,''));
    moodie_sync_pilot_req($id,$token,'PUT','/values/'.$range.'?valueInputOption=RAW',array('values'=>$padded));
    $read=moodie_sync_pilot_req($id,$token,'GET','/values/'.$range.'?valueRenderOption=UNFORMATTED_VALUE');
    if (($read['values']??array())!==$values) {
        throw new RuntimeException('Test snapshot was written but readback did not match. Inspect the pilot tab before continuing.');
    }
    return count($values)-1;
}
// Automatic local pilot is opt-in for explicit order IDs and one cycle only.
function moodie_sync_pilot_auto_config() {
    $a=get_option('moodie_sync_pilot_auto_config',array());
    return is_array($a)?$a:array();
}
function moodie_sync_pilot_auto_status() {
    $s=get_option('moodie_sync_pilot_auto_status',array());
    return is_array($s)?$s:array();
}
function moodie_sync_pilot_auto_active($a) {
    return moodie_sync_pilot_local() && !empty($a['enabled']) && (int)($a['expires']??0)>time();
}
function moodie_sync_pilot_lock($callback) {
    global $wpdb;
    $key='moodie_order_sync_'.md5(home_url());
    $locked=$wpdb->get_var($wpdb->prepare('SELECT GET_LOCK(%s,0)',$key));
    if ((string)$locked!=='1') throw new RuntimeException('Another synchronization is in progress or the database lock is unavailable. Try again.');
    try { return $callback(); }
    finally { $wpdb->get_var($wpdb->prepare('SELECT RELEASE_LOCK(%s)',$key)); }
}
function moodie_sync_pilot_clear_events() {
    wp_clear_scheduled_hook('moodie_sync_pilot_auto_tick');
    wp_clear_scheduled_hook('moodie_sync_pilot_auto_soon');
}
function moodie_sync_pilot_stop_auto($reason='Stopped by administrator.') {
    $a=moodie_sync_pilot_auto_config();
    $a['enabled']=false;
    update_option('moodie_sync_pilot_auto_config',$a,false);
    moodie_sync_pilot_clear_events();
    $s=moodie_sync_pilot_auto_status();
    $s['message']=$reason;
    update_option('moodie_sync_pilot_auto_status',$s,false);
    if (!empty(moodie_sync_pilot_fulfillment_auto_config()['enabled'])) moodie_sync_pilot_stop_fulfillment_auto('Automatic order export was stopped; fulfillment authorization revoked.');
}
add_filter('cron_schedules',function($s) {
    $s['moodie_sync_five_minutes']=array('interval'=>300,'display'=>'Moodie test order reconciliation every five minutes');
    return $s;
});
function moodie_sync_pilot_auto_enable($o,$ids) {
    if (!moodie_sync_pilot_local()) throw new RuntimeException('Automatic pilot is local only.');
    $rows=moodie_sync_pilot_rows($o['cycle']);
    $members=array_map(function($r){return (int)$r['order_id'];},$rows);
    // Enroll only known local Test Payment orders belonging to this cycle.
    // A cancelled test order can be enrolled; it will not be included in the snapshot.
    foreach ($ids as $id) {
        $order=wc_get_order($id);
        if (!in_array($id,$members,true) || !$order || !$order->get_payment_method() ||
            $order->get_payment_method_title()!=='Test Payment') {
            throw new RuntimeException('Order #'.$id.' is not a known local test order in this cycle.');
        }
    }
    if (!empty(moodie_sync_pilot_fulfillment_auto_config()['enabled'])) moodie_sync_pilot_stop_fulfillment_auto('Automatic order export was re-enrolled; fulfillment authorization revoked.');
    $a=array('enabled'=>true,'sheet_id'=>$o['sheet_id'],'key_path'=>$o['key_path'],
        'cycle'=>$o['cycle'],'ids'=>$ids,'expires'=>time()+DAY_IN_SECONDS);
    // Create the initial verified snapshot before turning on background synchronization.
    $n=moodie_sync_pilot_export_test($a,$ids,false);
    moodie_sync_pilot_clear_events();
    $scheduled=wp_schedule_event(time()+300,'moodie_sync_five_minutes','moodie_sync_pilot_auto_tick',array(),true);
    if (is_wp_error($scheduled) || !$scheduled) {
        moodie_sync_pilot_stop_auto('Could not schedule automatic checks. Initial snapshot was written; automatic sync is disabled.');
        throw new RuntimeException('Initial test snapshot verified, but automatic scheduling failed. Automatic sync is disabled.');
    }
    update_option('moodie_sync_pilot_auto_config',$a,false);
    update_option('moodie_sync_pilot_auto_status',array('ok'=>true,'message'=>'Initial automatic-pilot snapshot verified.',
        'last_attempt'=>time(),'verified_at'=>time(),'count'=>$n),false);
    return $n;
}
function moodie_sync_pilot_auto_run() {
    return moodie_sync_pilot_lock(function(){
        $a=moodie_sync_pilot_auto_config();
        if (!moodie_sync_pilot_auto_active($a)) {
            if (!empty($a['enabled'])) moodie_sync_pilot_stop_auto('Pilot expired or is no longer on the local test site.');
            return null;
        }
        $s=moodie_sync_pilot_auto_status();
        $s['last_attempt']=time();
        try {
            $n=moodie_sync_pilot_export_test($a,$a['ids'],false);
            $s=array('ok'=>true,'message'=>'Automatic test snapshot verified.','count'=>$n,
                'last_attempt'=>time(),'verified_at'=>time());
            update_option('moodie_sync_pilot_auto_status',$s,false);
            return $n;
        } catch (Throwable $e) {
            $s['ok']=false;
            $s['message']='Automatic sync failed; the spreadsheet may be stale. '.($e instanceof RuntimeException?$e->getMessage():'Unexpected error.');
            update_option('moodie_sync_pilot_auto_status',$s,false);
            throw new RuntimeException($s['message']);
        }
    });
}
function moodie_sync_pilot_cron() {
    try {moodie_sync_pilot_auto_run();} catch (Throwable $e) {
        // Do not expose order data or break unrelated WordPress scheduled actions.
    }
}
add_action('moodie_sync_pilot_auto_tick','moodie_sync_pilot_cron');
add_action('moodie_sync_pilot_auto_soon','moodie_sync_pilot_cron');
function moodie_sync_pilot_queue_change($id) {
    $a=moodie_sync_pilot_auto_config();
    if (!moodie_sync_pilot_auto_active($a) || !in_array((int)$id,$a['ids']??array(),true)) return;
    // Debounce edits; no network request is performed in checkout or the order-save hook.
    if (!wp_next_scheduled('moodie_sync_pilot_auto_soon')) {
        wp_schedule_single_event(time()+15,'moodie_sync_pilot_auto_soon');
    }
}
add_action('woocommerce_after_order_object_save',function($order) {
    if (is_object($order) && method_exists($order,'get_id')) moodie_sync_pilot_queue_change($order->get_id());
},100,1);
add_action('woocommerce_order_status_changed',function($id) {
    moodie_sync_pilot_queue_change($id);
},100,1);
add_action('woocommerce_order_refunded',function($id) {
    moodie_sync_pilot_queue_change($id);
},100,1);
register_deactivation_hook(__FILE__,function(){
    moodie_sync_pilot_stop_auto('Plugin deactivated; automatic pilot disabled.');
    moodie_sync_pilot_stop_fulfillment_auto('Plugin deactivated; fulfillment disabled.');
});
add_action('admin_menu',function(){
    add_submenu_page('woocommerce','Moodie Order Sync','Moodie Order Sync','manage_options','moodie-order-sync-pilot','moodie_sync_pilot_admin');
});
function moodie_sync_pilot_admin() {
    if (!current_user_can('manage_options')) return;
    $o=moodie_sync_pilot_options();
    $notice=get_transient('moodie_sync_pilot_notice_'.get_current_user_id());
    if ($notice) {
        delete_transient('moodie_sync_pilot_notice_'.get_current_user_id());
        echo '<div class="notice notice-'.($notice['ok']?'success':'error').'"><p>'.esc_html($notice['text']).'</p></div>';
    }
    echo '<div class="wrap"><h1>Moodie Order Sync — local test pilot</h1><p>Local pilot only. No live orders are exported. Test fulfillment is explicit and local only.</p>';
    echo '<form method="post" action="'.esc_url(admin_url('admin-post.php')).'">';
    wp_nonce_field('moodie_sync_pilot_action');
    echo '<input type="hidden" name="action" value="moodie_sync_pilot_action"><table class="form-table">';
    echo '<tr><th><label for="sheet_id">Spreadsheet ID</label></th><td><input class="regular-text" id="sheet_id" name="sheet_id" required value="'.esc_attr($o['sheet_id']??'').'"></td></tr>';
    echo '<tr><th><label for="key_path">Local credentials file path</label></th><td><input class="large-text" id="key_path" name="key_path" required placeholder="/Users/yourname/.moodie-private/credentials.json" value="'.esc_attr($o['key_path']??'').'"><p class="description">Enter the absolute path only. Do not paste private key contents.</p></td></tr>';
    echo '<tr><th><label for="cycle">Cutoff Tuesday (preview)</label></th><td><input type="date" id="cycle" name="cycle" value="'.esc_attr($o['cycle']??'').'"></td></tr></table>';
    echo '<p><button class="button button-primary" name="mode" value="probe">Save and test Google connection</button> <button class="button" name="mode" value="preview">Preview eligible orders</button></p>';
    if (moodie_sync_pilot_local()) {
        echo '<hr><h2>Export selected test orders</h2><p>Writes a private, test-only snapshot for the selected cutoff. Re-export replaces that cutoff’s pilot tab. Only eligible Test Payment orders explicitly listed below can be included. Names, email, phone and access codes are not exported.</p>';
        echo '<p><label for="test_ids">Test order IDs (comma-separated)</label><br><input id="test_ids" name="test_ids" class="regular-text" maxlength="1200" placeholder="Enter test order IDs"></p>';
        echo '<p><label><input type="checkbox" name="confirm_test" value="1"> I confirm these are test orders with test addresses, and authorize writing their addresses to my private spreadsheet.</label></p>';
        echo '<p><button class="button button-primary" name="mode" value="export_test">Export selected test orders</button></p>';
        $a=moodie_sync_pilot_auto_config();$status=moodie_sync_pilot_auto_status();
        $active=moodie_sync_pilot_auto_active($a);
        echo '<hr><h2>Automatic test synchronization</h2><p>Use the cutoff, IDs and confirmation above to authorize a 24-hour local test. The pilot automatically reconciles only these approved order IDs after changes and every five minutes when WordPress scheduled tasks run. It removes cancelled, ineligible or missing orders from its snapshot. No live orders are exported.</p>';
        echo '<p><strong>Status:</strong> '.($active?'Enabled (local test only)':'Disabled').'</p>';
        if (!empty($a['cycle'])) echo '<p><strong>Approved cycle:</strong> '.esc_html($a['cycle']).' · <strong>Order IDs:</strong> '.esc_html(implode(', ',$a['ids']??array())).'</p>';
        if ($active) echo '<p><strong>Expires (site time):</strong> '.esc_html(wp_date('M j, Y g:i A',(int)$a['expires'])).'</p>';
        if (!empty($status['message'])) echo '<p><strong>Last result:</strong> '.esc_html($status['message']).'</p>';
        if (isset($status['count'])) echo '<p><strong>Last verified eligible orders:</strong> '.esc_html((string)$status['count']).'</p>';
        if (!empty($status['verified_at'])) echo '<p><strong>Last verified (site time):</strong> '.esc_html(wp_date('M j, Y g:i:s A',(int)$status['verified_at'])).'</p>';
        if ($active && (!isset($status['ok']) || !$status['ok'] || time()-(int)($status['verified_at']??0)>900)) echo '<p class="notice notice-warning" style="padding:8px">The snapshot may be stale. Do not rely on it until synchronization is verified.</p>';
        echo '<p><button class="button button-primary" name="mode" value="auto_enable">'.($active?'Update approved test IDs / restart 24 hours':'Enable automatic test sync').'</button> ';
        if ($active) echo '<button class="button" name="mode" value="auto_now">Run sync now</button> <button class="button" name="mode" value="auto_disable">Disable automatic sync</button>';
        echo '</p><p class="description">LocalWP must be running. Scheduled jobs may wait for a site visit; this is not a production dispatch or guaranteed instant sync.</p>';
    }
    echo '</form>';
    if (moodie_sync_pilot_local()) moodie_sync_pilot_fulfillment_admin($o);
    echo '</div>';
}
add_action('admin_post_moodie_sync_pilot_action',function(){
    if (!current_user_can('manage_options')) wp_die('Forbidden','',array('response'=>403));
    check_admin_referer('moodie_sync_pilot_action');
    $notice=array('ok'=>false,'text'=>'Request not completed.');
    try {
        $o=array();
        foreach (array('sheet_id','key_path','cycle') as $field) {
            $o[$field]=isset($_POST[$field])&&is_string($_POST[$field])?trim(sanitize_text_field(wp_unslash($_POST[$field]))):'';
        }
        if (!preg_match('/^[A-Za-z0-9_-]{15,150}$/D',$o['sheet_id'])) throw new RuntimeException('Enter a valid spreadsheet ID.');
        if (strlen($o['key_path'])>4096 || strpos($o['key_path'],'/')!==0) throw new RuntimeException('Enter an absolute local file path.');
        update_option('moodie_sync_pilot_config',$o,false);
        $mode=isset($_POST['mode'])&&is_string($_POST['mode'])?sanitize_key(wp_unslash($_POST['mode'])):'';
        if ($mode==='probe') {
            moodie_sync_pilot_probe($o);
            $notice=array('ok'=>true,'text'=>'Google Sheets connection verified by writing and reading a synthetic test row. No customer data sent.');
        } elseif ($mode==='preview') {
            $counts=moodie_sync_pilot_preview($o['cycle']);
            $notice=array('ok'=>true,'text'=>sprintf('Preview only: %d eligible processing orders (%d DUOs), %d excluded, %d require review. No customer data sent.',
                $counts['eligible_orders'],$counts['eligible_duos'],$counts['excluded'],$counts['review']));
        } elseif ($mode==='export_test') {
            if (!moodie_sync_pilot_local() || ($_POST['confirm_test']??'')!=='1') throw new RuntimeException('Confirm local test-address export first.');
            $ids=moodie_sync_pilot_test_ids(isset($_POST['test_ids'])&&is_string($_POST['test_ids'])?wp_unslash($_POST['test_ids']):'');
            $count=moodie_sync_pilot_lock(function() use($o,$ids) {
                $a=moodie_sync_pilot_auto_config();
                if (moodie_sync_pilot_auto_active($a) && $a['sheet_id']===$o['sheet_id'] && $a['cycle']===$o['cycle']) {
                    throw new RuntimeException('Automatic sync owns this test snapshot. Use Run sync now or disable it first.');
                }
                return moodie_sync_pilot_export_test($o,$ids);
            });
            $notice=array('ok'=>true,'text'=>sprintf('Verified %d selected test order(s) in Pilot Orders %s. No live orders, names, emails, phone numbers or access codes exported.',$count,$o['cycle']));
        } elseif ($mode==='auto_enable') {
            if (!moodie_sync_pilot_local() || ($_POST['confirm_test']??'')!=='1') throw new RuntimeException('Confirm the selected local test addresses first.');
            $ids=moodie_sync_pilot_test_ids(isset($_POST['test_ids'])&&is_string($_POST['test_ids'])?wp_unslash($_POST['test_ids']):'');
            $count=moodie_sync_pilot_lock(function()use($o,$ids){return moodie_sync_pilot_auto_enable($o,$ids);});
            $notice=array('ok'=>true,'text'=>sprintf('Automatic test sync enabled for 24 hours. %d eligible approved test order(s) verified.',$count));
        } elseif ($mode==='auto_now') {
            $count=moodie_sync_pilot_auto_run();
            if ($count===null) throw new RuntimeException('Automatic test sync is not enabled.');
            $notice=array('ok'=>true,'text'=>sprintf('Automatic test snapshot verified: %d eligible approved order(s).',$count));
        } elseif ($mode==='auto_disable') {
            moodie_sync_pilot_lock(function(){moodie_sync_pilot_stop_auto();});
            $notice=array('ok'=>true,'text'=>'Automatic test sync disabled. Existing test snapshot retained.');
        } else throw new RuntimeException('Unknown action.');
    } catch (RuntimeException $e) { $notice['text']=$e->getMessage(); }
      catch (Throwable $e) { $notice['text']='Unexpected pilot error. If exporting, check the pilot tab before retrying.'; }
    set_transient('moodie_sync_pilot_notice_'.get_current_user_id(),$notice,60);
    wp_safe_redirect(admin_url('admin.php?page=moodie-order-sync-pilot')); exit;
});



// 0.4.0: Read-only preview of the driver's private test fulfillment receipts.
// This version intentionally never updates an order status, sends email, or
// changes the existing order export. Only the administrator can preview.
function moodie_sync_pilot_receipt_headers() {
    return array('Mode','Cutoff Tuesday','Order ID','DUOs','Status','Delivered UTC','Proof','Order digest','Receipt ID','Published UTC');
}
function moodie_sync_pilot_receipt_time($value) {
    if (!is_string($value) || !preg_match('/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/D',$value)) {
        throw new RuntimeException('Invalid UTC timestamp in receipt. Preview blocked.');
    }
    $dt=DateTimeImmutable::createFromFormat('!Y-m-d\TH:i:s.v\Z',$value,new DateTimeZone('UTC'));
    if (!$dt || $dt->format('Y-m-d\TH:i:s.v\Z')!==$value) throw new RuntimeException('Invalid receipt timestamp.');
    return $dt->getTimestamp();
}
function moodie_sync_pilot_receipt_parse($values,$cycle,$now) {
    if (!is_array($values) || !$values || $values[0]!==moodie_sync_pilot_receipt_headers() || count($values)>101) {
        throw new RuntimeException('Unexpected fulfillment receipt headers or dimensions.');
    }
    $orders=array();$seen=array();
    foreach (array_slice($values,1) as $row) {
        if (!is_array($row) || count($row)!==10 || $row[0]!=='TEST ONLY' || $row[1]!==$cycle ||
            !is_string($row[2]) || !preg_match('/^[1-9][0-9]{0,9}$/D',$row[2]) ||
            !is_int($row[3]) || $row[3]<1 || $row[4]!=='delivered' || $row[6]!=='verified' ||
            !is_string($row[7]) || !preg_match('/^[A-Za-z0-9_-]{43}$/D',$row[7]) ||
            !is_string($row[8]) || !preg_match('/^[A-Za-z0-9_-]{43}$/D',$row[8])) {
            throw new RuntimeException('Invalid, non-test, unverified, or wrong-cycle fulfillment receipt. Preview blocked.');
        }
        if (isset($orders[$row[2]]) || isset($seen[$row[8]])) throw new RuntimeException('Duplicate test order or receipt ID. Preview blocked.');
        $delivered=moodie_sync_pilot_receipt_time($row[5]);
        $published=moodie_sync_pilot_receipt_time($row[9]);
        if ($delivered>$published || $published>$now+300 || $published<$now-DAY_IN_SECONDS) {
            throw new RuntimeException('Test receipt is stale or has inconsistent timestamps. Republish from the planner.');
        }
        $seen[$row[8]]=true;$orders[$row[2]]=$row;
    }
    return $orders;
}
function moodie_sync_pilot_js_trim($value) {
    // JavaScript String.trim's whitespace set, including BOM, but not NEL.
    $ws='[\\x{0009}-\\x{000D}\\x{0020}\\x{00A0}\\x{1680}\\x{2000}-\\x{200A}\\x{2028}\\x{2029}\\x{202F}\\x{205F}\\x{3000}\\x{FEFF}]';
    $out=preg_replace('/^'.$ws.'+|'.$ws.'+$/u','',(string)$value);
    if ($out===null) throw new RuntimeException('Order address text could not be normalized.');
    return $out;
}
function moodie_sync_pilot_receipt_digest($cycle,$row) {
    // Mirror the planner's exact canonical JSON array and SHA-256 base64url digest.
    $fields=array_map('moodie_sync_pilot_js_trim',array_slice($row,4,6));
    list($street,$unit,$city,$state,$zip,$country)=$fields;
    if (!$street || !$city || !preg_match('/^[A-Z]{2}$/D',$state) || !preg_match('/^\d{5}(?:-\d{4})?$/D',$zip) || $country!=='US') {
        throw new RuntimeException('Local order has incomplete delivery address.');
    }
    $address=implode(', ',array_values(array_filter(array($street,$unit,$city,$state.' '.$zip,$country),function($v){return $v!=='';})));
    $json=wp_json_encode(array($cycle,(string)$row[2],(int)$row[3],$address),JSON_UNESCAPED_SLASHES|JSON_UNESCAPED_UNICODE|JSON_UNESCAPED_LINE_TERMINATORS);
    if (!is_string($json)) throw new RuntimeException('Local order digest could not be calculated.');
    return moodie_sync_pilot_b64(hash('sha256',$json,true));
}
function moodie_sync_pilot_fulfillment_receipts($o,$receipt_id,$cycle) {
    if (!moodie_sync_pilot_local()) throw new RuntimeException('Fulfillment preview is local test only.');
    if (!mo_ops_valid_date($cycle)) throw new RuntimeException('Choose a valid cutoff Tuesday.');
    if ($receipt_id===$o['sheet_id']) throw new RuntimeException('Use the separate fulfillment receipt spreadsheet, not the order snapshot.');
    // The same service account is a Viewer of the new file. Request a read-only
    // OAuth token even though the account is an Editor of the original snapshot.
    $token=moodie_sync_pilot_token($o['key_path'],true);
    $range=rawurlencode("'Test Receipts'!A1:J101");
    $read=moodie_sync_pilot_req($receipt_id,$token,'GET','/values/'.$range.'?valueRenderOption=UNFORMATTED_VALUE');
    return moodie_sync_pilot_receipt_parse($read['values']??array(),$cycle,time());
}
function moodie_sync_pilot_fulfillment_preview($o,$receipt_id,$cycle,$ids) {
    $receipts=moodie_sync_pilot_fulfillment_receipts($o,$receipt_id,$cycle);
    $local=moodie_sync_pilot_test_values($cycle,$ids,false);
    $eligible=array();
    foreach (array_slice($local,1) as $row) $eligible[(string)$row[2]]=$row;
    $results=array();$matched=0;
    foreach ($ids as $id) {
        $receipt=$receipts[(string)$id]??null;
        $row=$eligible[(string)$id]??null;
        if (!$receipt) { $reason='No published receipt for this selected test order.'; }
        elseif (!$row) { $reason='Local order is not eligible (status, payment, reservation, refund, review, or cycle).'; }
        elseif ($receipt[3]!==$row[3] || !hash_equals($receipt[7],moodie_sync_pilot_receipt_digest($cycle,$row))) {
            $reason='Local order quantity or delivery address differs from the receipt.';
        } else { $reason='Matched — eligible local Test Payment order and verified receipt.';$matched++; }
        $results[]=array('id'=>$id,'result'=>$reason);
    }
    return array('matched'=>$matched,'selected'=>count($ids),'unselected'=>count(array_diff(array_keys($receipts),$ids)),'rows'=>$results);
}
// Suppress standard WooCommerce completion email only for a marked local test
// order, including deferred transactional email. Extensions may use other hooks.
add_filter('woocommerce_email_enabled_customer_completed_order',function($enabled,$object,$email=null){
    if (!moodie_sync_pilot_local() || !is_object($object) || !method_exists($object,'get_meta') || !method_exists($object,'get_payment_method_title')) return $enabled;
    if ($object->get_payment_method_title()==='Test Payment' &&
        preg_match('/^[A-Za-z0-9_-]{43}$/D',(string)$object->get_meta('_moodie_test_fulfillment_receipt_id'))) return false;
    return $enabled;
},999,3);
function moodie_sync_pilot_complete_test($o,$receipt_id,$cycle,$ids,$expected=null,$expires=null) {
    if (!moodie_sync_pilot_local() || count($ids)!==1) throw new RuntimeException('This completion pilot accepts exactly one explicitly selected local test order.');
    $id=(int)$ids[0];
    $receipts=moodie_sync_pilot_fulfillment_receipts($o,$receipt_id,$cycle);
    $receipt=$receipts[(string)$id]??null;
    if (!$receipt) throw new RuntimeException('No valid recent receipt for the selected order.');
    if ($expected!==null && ($receipt!==$expected || time()>=(int)$expires)) throw new RuntimeException('The authorized receipt changed or the automatic pilot expired. No completion attempted.');
    $order=wc_get_order($id);
    if (!$order || $order->get_payment_method_title()!=='Test Payment' || !$order->get_payment_method()) throw new RuntimeException('Selected order is not a local Test Payment order.');
    $marker=(string)$order->get_meta('_moodie_test_fulfillment_receipt_id');
    if ($marker!=='') {
        if (hash_equals($marker,$receipt[8]) && $order->get_status()==='completed') {
            return 'Test order #'.$id.' already completed with this receipt. No duplicate status update made.';
        }
        throw new RuntimeException('This test order has a prior fulfillment attempt or different receipt. Inspect the order status and notes before retrying.');
    }
    // Strict local eligibility and exact digest before mutation.
    $local=moodie_sync_pilot_test_values($cycle,$ids,true);
    if (count($local)!==2 || $local[1][3]!==$receipt[3] ||
        !hash_equals($receipt[7],moodie_sync_pilot_receipt_digest($cycle,$local[1]))) throw new RuntimeException('Local order no longer matches the verified receipt. Nothing completed.');
    $order=wc_get_order($id);
    if (!$order || $order->get_status()!=='processing' || $order->get_payment_method_title()!=='Test Payment' || !$order->get_payment_method() ||
        (string)$order->get_meta('_moodie_test_fulfillment_receipt_id')!=='') throw new RuntimeException('Local order changed before completion. Nothing completed.');
    if ($expires!==null && time()>=(int)$expires) throw new RuntimeException('Automatic pilot expired. No completion attempted.');
    // Persist intent before triggering status hooks; fail closed on uncertain outcome.
    $order->update_meta_data('_moodie_test_fulfillment_receipt_id',$receipt[8]);
    $order->update_meta_data('_moodie_test_fulfillment_delivered_utc',$receipt[5]);
    $order->update_meta_data('_moodie_test_fulfillment_phase','attempted');
    $order->save_meta_data();
    $order=wc_get_order($id);
    if (!$order || $order->get_status()!=='processing' || !hash_equals($receipt[8],(string)$order->get_meta('_moodie_test_fulfillment_receipt_id'))) throw new RuntimeException('Receipt marker or status not verified. Inspect the test order before retrying.');
    $local=moodie_sync_pilot_test_values($cycle,$ids,true);
    if (count($local)!==2 || $local[1][3]!==$receipt[3] || !hash_equals($receipt[7],moodie_sync_pilot_receipt_digest($cycle,$local[1]))) throw new RuntimeException('Local order changed after saving the receipt marker. Inspect before retrying.');
    $order=wc_get_order($id);
    if (!$order || $order->get_status()!=='processing' || $order->get_payment_method_title()!=='Test Payment' ||
        !hash_equals($receipt[8],(string)$order->get_meta('_moodie_test_fulfillment_receipt_id'))) throw new RuntimeException('Order changed before the completion request.');
    if ($expires!==null && time()>=(int)$expires) throw new RuntimeException('Pilot expired after recording intent. Inspect the test order before retrying.');
    $updated=$order->update_status('completed','Moodie TEST fulfillment: verified driver receipt. Standard completed-order email suppressed.',false);
    $after=wc_get_order($id);
    if (!$updated || !$after || $after->get_status()!=='completed' || !hash_equals($receipt[8],(string)$after->get_meta('_moodie_test_fulfillment_receipt_id'))) throw new RuntimeException('Completion not confirmed. Inspect the order status before retrying; no automatic repeat.');
    $after->update_meta_data('_moodie_test_fulfillment_phase','applied');
    $after->save_meta_data();
    return 'Test order #'.$id.' completed from the verified driver receipt. Standard WooCommerce completion email suppressed.';
}
// One-shot scheduled completion. A separate per-run handoff token binds
// an explicitly authorized local order to a freshly frozen driver receipt.
// Merely publishing an ordinary receipt can never trigger automatic completion.
function moodie_sync_pilot_fulfillment_auto_config() {
    $a=get_option('moodie_sync_pilot_fulfillment_auto',array());
    return is_array($a)?$a:array();
}
function moodie_sync_pilot_fulfillment_auto_active($a) {
    return moodie_sync_pilot_local() && !empty($a['enabled']) && (int)($a['expires']??0)>time();
}
function moodie_sync_pilot_stop_fulfillment_auto($message) {
    $a=moodie_sync_pilot_fulfillment_auto_config();
    $a['enabled']=false;
    update_option('moodie_sync_pilot_fulfillment_auto',$a,false);
    wp_clear_scheduled_hook('moodie_sync_pilot_fulfillment_tick');
    update_option('moodie_sync_pilot_fulfillment_auto_result',array('message'=>$message,'at'=>time()),false);
}
function moodie_sync_pilot_fulfillment_auto_status($message) {
    update_option('moodie_sync_pilot_fulfillment_auto_result',array('message'=>$message,'at'=>time()),false);
}
function moodie_sync_pilot_auto_export_matches($a) {
    $export=moodie_sync_pilot_auto_config();
    return moodie_sync_pilot_auto_active($export) && ($export['sheet_id']??null)===$a['sheet_id'] &&
        ($export['key_path']??null)===$a['key_path'] && ($export['cycle']??null)===$a['cycle'] &&
        ($export['ids']??array())===array($a['id']);
}
function moodie_sync_pilot_arm_fulfillment($o,$receipt_id,$cycle,$ids) {
    if (!moodie_sync_pilot_local() || count($ids)!==1) throw new RuntimeException('Select one fresh local Test Payment order.');
    if ($receipt_id===$o['sheet_id'] || !mo_ops_valid_date($cycle)) throw new RuntimeException('Use a separate receipt spreadsheet and valid cutoff Tuesday.');
    if (moodie_sync_pilot_fulfillment_auto_active(moodie_sync_pilot_fulfillment_auto_config())) throw new RuntimeException('Stop the existing one-shot pilot before arming another.');
    $id=(int)$ids[0];
    $a=array('id'=>$id,'cycle'=>$cycle,'sheet_id'=>$o['sheet_id'],'key_path'=>$o['key_path'],'receipt_sheet_id'=>$receipt_id);
    if (!moodie_sync_pilot_auto_export_matches($a)) throw new RuntimeException('First enable automatic order export for exactly this one test order and cutoff.');
    $local=moodie_sync_pilot_test_values($cycle,array($id),true);
    $order=wc_get_order($id);
    if (count($local)!==2 || !$order || (string)$order->get_meta('_moodie_test_fulfillment_receipt_id')!=='') throw new RuntimeException('Use a fresh eligible test order without a previous completion attempt.');
    // Validate the existing private receipt connection without requiring any
    // old receipts to remain fresh. No write to the receipt spreadsheet.
    $token=moodie_sync_pilot_token($a['key_path'],true);
    $range=rawurlencode("'Test Receipts'!A1:J1");
    $header=moodie_sync_pilot_req($receipt_id,$token,'GET','/values/'.$range.'?valueRenderOption=UNFORMATTED_VALUE');
    if (($header['values']??array())!==array(moodie_sync_pilot_receipt_headers())) throw new RuntimeException('Unexpected receipt sheet header.');
    $a['digest']=moodie_sync_pilot_receipt_digest($cycle,$local[1]);
    $a['duos']=(int)$local[1][3];
    $a['token']=bin2hex(random_bytes(24));
    $a['armed']=time();
    $a['expires']=$a['armed']+DAY_IN_SECONDS;
    $a['enabled']=true;
    wp_clear_scheduled_hook('moodie_sync_pilot_fulfillment_tick');
    $scheduled=wp_schedule_event(time()+300,'moodie_sync_five_minutes','moodie_sync_pilot_fulfillment_tick',array(),true);
    if (is_wp_error($scheduled)||!$scheduled) {
        moodie_sync_pilot_stop_fulfillment_auto('Could not schedule the fulfillment pilot.');
        throw new RuntimeException('Automatic fulfillment scheduling failed.');
    }
    update_option('moodie_sync_pilot_fulfillment_auto',$a,false);
    moodie_sync_pilot_fulfillment_auto_status('Armed — waiting for the matching frozen driver handoff. No order changed.');
    return 'Automatic test fulfillment armed for order #'.$id.' for up to 24 hours. Copy the handoff code into the updated planner.';
}
function moodie_sync_pilot_handoff_headers() {
    return array_merge(moodie_sync_pilot_receipt_headers(),array('Handoff code'));
}
function moodie_sync_pilot_read_handoff($a) {
    $token=moodie_sync_pilot_token($a['key_path'],true);
    $meta=moodie_sync_pilot_req($a['receipt_sheet_id'],$token,'GET','?fields=sheets(properties(title,gridProperties(rowCount,columnCount)))');
    $found=false;
    foreach (($meta['sheets']??array()) as $sheet) {
        $p=$sheet['properties']??array();
        if (($p['title']??'')!=='Test Auto Handoff') continue;
        if (($p['gridProperties']['rowCount']??0)!==2 || ($p['gridProperties']['columnCount']??0)!==11) throw new RuntimeException('Unexpected automatic handoff tab size.');
        $found=true;
    }
    if (!$found) return null;
    $range=rawurlencode("'Test Auto Handoff'!A1:K2");
    $read=moodie_sync_pilot_req($a['receipt_sheet_id'],$token,'GET','/values/'.$range.'?valueRenderOption=UNFORMATTED_VALUE');
    $values=$read['values']??array();
    if (!$values || $values===array(moodie_sync_pilot_handoff_headers())) return null;
    if (count($values)!==2 || $values[0]!==moodie_sync_pilot_handoff_headers() || !is_array($values[1]) || count($values[1])!==11) throw new RuntimeException('Invalid automatic handoff schema.');
    $row=$values[1];
    // Old handoffs cannot complete new orders; wait for the exact random code.
    if (!is_string($row[10]) || !hash_equals($a['token'],$row[10])) return null;
    $receipt=array_slice($row,0,10);
    $parsed=moodie_sync_pilot_receipt_parse(array(moodie_sync_pilot_receipt_headers(),$receipt),$a['cycle'],time());
    if (!isset($parsed[(string)$a['id']]) || $receipt[3]!==$a['duos'] || !hash_equals($a['digest'],$receipt[7]) ||
        moodie_sync_pilot_receipt_time($receipt[5])<$a['armed'] || moodie_sync_pilot_receipt_time($receipt[9])<$a['armed']) {
        throw new RuntimeException('Matching handoff code has an unexpected order, quantity, address or timestamp. Nothing completed.');
    }
    return $receipt;
}
function moodie_sync_pilot_fulfillment_auto_run() {
    return moodie_sync_pilot_lock(function(){
        $a=moodie_sync_pilot_fulfillment_auto_config();
        if (!moodie_sync_pilot_fulfillment_auto_active($a)) {
            if (!empty($a['enabled'])) moodie_sync_pilot_stop_fulfillment_auto('Automatic fulfillment expired or is not local.');
            return 'Automatic fulfillment is not active.';
        }
        if (!moodie_sync_pilot_auto_export_matches($a)) {
            moodie_sync_pilot_stop_fulfillment_auto('Approved automatic export changed or expired. No completion attempted.');
            return 'Automatic fulfillment stopped: approved export changed or expired.';
        }
        $order=wc_get_order($a['id']);
        if (!$order || $order->get_status()!=='processing' || $order->get_payment_method_title()!=='Test Payment' || (string)$order->get_meta('_moodie_test_fulfillment_receipt_id')!=='') {
            moodie_sync_pilot_stop_fulfillment_auto('Order is no longer an unattempted Processing test order. Inspect it. No automatic retry.');
            return 'Automatic fulfillment stopped: order requires inspection.';
        }
        try {
            $receipt=moodie_sync_pilot_read_handoff($a);
            if (!$receipt) {
                $message='Waiting for the matching driver handoff. No order changed.';
                moodie_sync_pilot_fulfillment_auto_status($message);
                return $message;
            }
            $local=moodie_sync_pilot_test_values($a['cycle'],array($a['id']),true);
            if (count($local)!==2 || !hash_equals($a['digest'],moodie_sync_pilot_receipt_digest($a['cycle'],$local[1]))) throw new RuntimeException('Authorized order changed. No completion attempted.');
            if (!moodie_sync_pilot_auto_export_matches($a)||!moodie_sync_pilot_fulfillment_auto_active($a)) throw new RuntimeException('Authorization expired or changed.');
            // Disarm BEFORE attempting WooCommerce mutation. A crash, timeout
            // or status-hook error cannot trigger an automatic repeat.
            moodie_sync_pilot_stop_fulfillment_auto('Completion attempt started. Inspect the order if this result is not updated; no automatic repeat.');
            if (!empty(moodie_sync_pilot_fulfillment_auto_config()['enabled'])) throw new RuntimeException('Could not verify one-shot disarm. No completion attempted.');
            $message=moodie_sync_pilot_complete_test($a,$a['receipt_sheet_id'],$a['cycle'],array($a['id']),$receipt,$a['expires']);
            moodie_sync_pilot_fulfillment_auto_status('Automatic completion verified. '.$message);
            return 'Automatic completion verified. '.$message;
        } catch (Throwable $e) {
            $message='Automatic fulfillment stopped. '.($e instanceof RuntimeException?$e->getMessage():'Unexpected error. Inspect the order.');
            moodie_sync_pilot_stop_fulfillment_auto($message);
            return $message;
        }
    });
}
add_action('moodie_sync_pilot_fulfillment_tick',function(){
    try {moodie_sync_pilot_fulfillment_auto_run();} catch (Throwable $e) { /* no order details in logs */ }
});
function moodie_sync_pilot_fulfillment_admin($o) {
    $config=get_option('moodie_sync_pilot_fulfillment_config',array());
    if (!is_array($config)) $config=array();
    $result=get_transient('moodie_sync_pilot_fulfillment_result_'.get_current_user_id());
    if ($result) {
        delete_transient('moodie_sync_pilot_fulfillment_result_'.get_current_user_id());
        echo '<div class="notice notice-'.(!empty($result['ok'])?'success':'warning').'"><p>'.esc_html($result['message']).'</p></div>';
    }
    echo '<hr><h2>Fulfillment receipt preview & completion (local test only)</h2><p>Read-only validation or explicitly confirmed completion of one eligible local Test Payment order. Requires the separate private Test Receipts spreadsheet shared Viewer-only with the existing service account.</p>';
    echo '<form method="post" action="'.esc_url(admin_url('admin-post.php')).'">';
    wp_nonce_field('moodie_sync_pilot_fulfillment_action');
    echo '<input type="hidden" name="action" value="moodie_sync_pilot_fulfillment_action">';
    echo '<table class="form-table"><tr><th><label for="receipt_sheet_id">Receipt spreadsheet ID</label></th><td><input class="regular-text" id="receipt_sheet_id" name="receipt_sheet_id" required value="'.esc_attr($config['receipt_sheet_id']??'').'"><p class="description">Use the ID from the separate Moodie TEST Fulfillment Receipts spreadsheet.</p></td></tr>';
    echo '<tr><th><label for="receipt_cycle">Cutoff Tuesday</label></th><td><input type="date" id="receipt_cycle" name="receipt_cycle" required value="'.esc_attr($config['cycle']??($o['cycle']??'')).'"></td></tr>';
    echo '<tr><th><label for="receipt_ids">Explicit local test order IDs</label></th><td><input id="receipt_ids" name="receipt_ids" class="regular-text" maxlength="1200" required value="'.esc_attr(implode(', ',$config['ids']??array())).'"></td></tr></table>';
    echo '<p><button class="button button-secondary" type="submit" name="fulfillment_mode" value="preview">Read and validate test receipts</button></p>';
    echo '<p><label><input type="checkbox" name="confirm_completion" value="1"> I authorize completing the single selected local Test Payment order using the verified receipt. I understand this changes its status and removes it from the active delivery snapshot.</label></p>';
    echo '<p><button class="button button-primary" type="submit" name="fulfillment_mode" value="complete">Complete verified test order</button></p>';
    $a=moodie_sync_pilot_fulfillment_auto_config();
    $active=moodie_sync_pilot_fulfillment_auto_active($a);
    $status=get_option('moodie_sync_pilot_fulfillment_auto_result',array());
    echo '<hr><h2>Automatic test fulfillment (one order, 24 hours)</h2><p>First enable automatic order export for exactly one fresh local Test Payment order. Arm completion below. Only a matching new driver handoff can complete it. The ordinary receipt alone is not sufficient.</p>';
    echo '<p><strong>Status:</strong> '.($active?'Armed — waiting for driver handoff':'Disabled').'</p>';
    if (!empty($status['message'])) echo '<p><strong>Last result:</strong> '.esc_html($status['message']).'</p>';
    if ($active) {
        echo '<p>Order #'.esc_html((string)$a['id']).' · Cutoff '.esc_html($a['cycle']).' · Expires '.esc_html(wp_date('M j, Y g:i A',(int)$a['expires'])).'</p>';
        echo '<p><label for="handoff_code">Private one-time handoff code</label><br><input id="handoff_code" class="large-text code" readonly value="'.esc_attr($a['token']).'"></p><p class="description">Copy only into your private Route Planner. Do not share this code.</p>';
        echo '<p><button class="button" formnovalidate name="fulfillment_mode" value="auto_check">Check handoff now</button> <button class="button" formnovalidate name="fulfillment_mode" value="auto_stop">Stop automatic fulfillment</button></p>';
    } else {
        echo '<p><label><input type="checkbox" name="confirm_auto_fulfillment" value="1"> I authorize the selected fresh local test order to be completed once automatically after a matching verified driver handoff.</label></p>';
        echo '<p><button class="button button-primary" name="fulfillment_mode" value="auto_arm">Arm automatic test fulfillment</button></p>';
    }
    echo '<p class="description">Checks run every five minutes when LocalWP and WordPress scheduled jobs are running. Standard completed-order email is suppressed for the marked local test order. Third-party hooks may behave independently.</p></form>';
    if (!empty($result['rows'])) {
        echo '<table class="widefat striped"><thead><tr><th>Order</th><th>Preview result</th></tr></thead><tbody>';
        foreach ($result['rows'] as $row) echo '<tr><td>#'.esc_html((string)$row['id']).'</td><td>'.esc_html($row['result']).'</td></tr>';
        echo '</tbody></table>';
    }
}
add_action('admin_post_moodie_sync_pilot_fulfillment_action',function(){
    if (!current_user_can('manage_options') || !moodie_sync_pilot_local()) wp_die('Forbidden','',array('response'=>403));
    check_admin_referer('moodie_sync_pilot_fulfillment_action');
    $result=array('ok'=>false,'message'=>'Receipt preview failed.');
    try {
        $mode=isset($_POST['fulfillment_mode'])&&is_string($_POST['fulfillment_mode'])?sanitize_key(wp_unslash($_POST['fulfillment_mode'])):'preview';
        if ($mode==='auto_stop' || $mode==='auto_check') {
            if ($mode==='auto_stop') {
                moodie_sync_pilot_lock(function(){moodie_sync_pilot_stop_fulfillment_auto('Stopped by administrator.');});
                $result=array('ok'=>true,'message'=>'Automatic test fulfillment stopped.');
            } else {
                $message=moodie_sync_pilot_fulfillment_auto_run();
                $result=array('ok'=>strpos($message,'stopped')===false,'message'=>$message);
            }
            set_transient('moodie_sync_pilot_fulfillment_result_'.get_current_user_id(),$result,120);
            wp_safe_redirect(admin_url('admin.php?page=moodie-order-sync-pilot'));exit;
        }
        $o=moodie_sync_pilot_options();
        $receipt_id=isset($_POST['receipt_sheet_id'])&&is_string($_POST['receipt_sheet_id'])?trim(sanitize_text_field(wp_unslash($_POST['receipt_sheet_id']))):'';
        $cycle=isset($_POST['receipt_cycle'])&&is_string($_POST['receipt_cycle'])?trim(sanitize_text_field(wp_unslash($_POST['receipt_cycle']))):'';
        if (!preg_match('/^[A-Za-z0-9_-]{15,150}$/D',$receipt_id) || empty($o['key_path']) || empty($o['sheet_id'])) throw new RuntimeException('Configure the original connection and enter a valid separate receipt spreadsheet ID.');
        $ids=moodie_sync_pilot_test_ids(isset($_POST['receipt_ids'])&&is_string($_POST['receipt_ids'])?wp_unslash($_POST['receipt_ids']):'');
        update_option('moodie_sync_pilot_fulfillment_config',array('receipt_sheet_id'=>$receipt_id,'cycle'=>$cycle,'ids'=>$ids),false);
        if ($mode==='auto_arm') {
            if (($_POST['confirm_auto_fulfillment']??'')!=='1') throw new RuntimeException('Explicit automatic local test completion confirmation required.');
            $message=moodie_sync_pilot_lock(function()use($o,$receipt_id,$cycle,$ids){return moodie_sync_pilot_arm_fulfillment($o,$receipt_id,$cycle,$ids);});
            $result=array('ok'=>true,'message'=>$message);
        } elseif ($mode==='complete') {
            if (($_POST['confirm_completion']??'')!=='1') throw new RuntimeException('Explicit local test completion confirmation required.');
            $message=moodie_sync_pilot_lock(function()use($o,$receipt_id,$cycle,$ids){
                if (moodie_sync_pilot_fulfillment_auto_active(moodie_sync_pilot_fulfillment_auto_config())) throw new RuntimeException('Stop automatic fulfillment before using manual completion.');
                return moodie_sync_pilot_complete_test($o,$receipt_id,$cycle,$ids);
            });
            $result=array('ok'=>true,'message'=>$message);
        } elseif ($mode==='preview') {
            $preview=moodie_sync_pilot_lock(function()use($o,$receipt_id,$cycle,$ids){return moodie_sync_pilot_fulfillment_preview($o,$receipt_id,$cycle,$ids);});
            $result=array('ok'=>$preview['matched']===$preview['selected'],'rows'=>$preview['rows'],
                'message'=>sprintf('Read-only fulfillment preview: %d of %d selected test order(s) matched; %d unselected receipt(s) ignored. No WooCommerce orders changed.',$preview['matched'],$preview['selected'],$preview['unselected']));
        } else throw new RuntimeException('Unknown fulfillment action.');
    } catch (RuntimeException $e) { $result['message']=$e->getMessage(); }
      catch (Throwable $e) { $result['message']='Unexpected fulfillment error. If completing, inspect the local order status before retrying.'; }
    set_transient('moodie_sync_pilot_fulfillment_result_'.get_current_user_id(),$result,120);
    wp_safe_redirect(admin_url('admin.php?page=moodie-order-sync-pilot'));exit;
});
