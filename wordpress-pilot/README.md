# Moodie Order Sync — connection pilot (draft 0.1.0)

This is a separate WordPress plugin, not a replacement for Moodie Operations. It does not change checkout, reservations, order status, payments, emails or route-planner files. It has no activation-time network requests, no cron and no public endpoints. Do not put credentials, spreadsheet identifiers, or customer data into the repository.

## Status
Source draft only. PHP lint and WordPress/LocalWP integration tests are pending because the build executor is unavailable. Do not install on a live store. Use a backed-up LocalWP site and a private spreadsheet containing no real customer data for the pilot.

## Local validation and installation
1. Download the raw moodie-order-sync.php file into a new folder called moodie-order-sync in Downloads.
2. In LocalWP, use the site's Open Site Shell feature and run `php -l "$HOME/Downloads/moodie-order-sync/moodie-order-sync.php"`. Stop if there is any warning/error or the path differs.
3. Once lint succeeds, compress the folder as a ZIP, upload it in WordPress Plugins > Add New > Upload Plugin and activate the **separate** pilot. Keep Moodie Operations 1.0.2 active.
4. Open WooCommerce > Moodie Order Sync. Enter the actual private spreadsheet ID and absolute credentials file path. The JSON stays outside the web root with permissions 600. Only a file path and ID are saved to the WordPress settings, never the secret itself.
5. Click **Save and test Google connection**. This writes and reads only a synthetic connection row in the dedicated Sync Test tab A1:C2. Do not use this tab for other content. There are no customer records sent to Google. If an HTTP error appears, do not send the credentials or token; share just the error code.
6. Choose a cutoff Tuesday and click **Preview eligible orders**. It counts held reservations for the cycle with processing status, paid date, no review flags, unchanged quantity, no refunds, complete shipping address and matching order cycle metadata. Cancelled, completed, on-hold, unpaid and failed orders are not eligible; missing or questionable data is counted for review. This is a preliminary filter, not a payment reconciliation or route export.

## Next phase
After local syntax and runtime validation, integrate the full order manifest using the existing checkout access-instructions field after confirming its exact storage key; add cycle-scoped upserts, stale-order reconciliation, persistent plans and delivery confirmation. No actual customer exports or automatic synchronization are implemented in this draft. Only administrators can initiate the test/preview, both use POST and CSRF checks. The service account should have spreadsheet-specific access only, no Cloud admin role.

Before production, verify that the original delivery app's public JSONP endpoint is no longer exposing real data; review key storage and rotation, usage limits, delivery status updates, data retention and authorization.
