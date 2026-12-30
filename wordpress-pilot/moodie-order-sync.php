<?php
/**
 * Plugin Name: Moodie Order Sync — Connection Pilot
 * Description: Private Google Sheets connection, eligibility preview, and optional scheduled local test-order snapshots.
 * Version: 0.3.0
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
function moodie_sync_pilot_token($path) {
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
        'iss'=>$c['client_email'], 'scope'=>'https://www.googleapis.com/auth/spreadsheets',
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
    echo '<div class="wrap"><h1>Moodie Order Sync — automatic test pilot</h1><p>Local pilot only. No live orders are exported. No checkout or fulfillment changes.</p>';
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
    echo '</form></div>';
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


