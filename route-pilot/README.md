# Moodie Route Planner — private pilot

This is a separate Apps Script web app, not a replacement for the existing delivery app or its spreadsheet backend. Do not paste customer addresses, owner email, credentials or keys into GitHub. Do not run the old setupDeliverySheet function on real orders: it overwrites the first rows. If the old JSONP deployment is public it should be disabled before real customer data is used; disabling it will stop the original app's synchronization.

## Setup
1. Create a new standalone Apps Script project at https://script.google.com/home, named Moodie Route Planner.
2. Create or select a standard Google Cloud project that you control. Enable billing and Route Optimization API; ensure your signed-in user can call optimizeTours, and configure the OAuth consent screen / test user if necessary. Review pricing and quotas; API calls can incur charges.
3. In Apps Script project settings link that project's numeric project number. Enable the manifest editor and replace the new project's Code.gs and appsscript.json with the corresponding files here. Add an HTML file named Driver and paste Driver.html.
4. Set Script Properties OWNER_EMAIL (your signed-in Google email) and CLOUD_PROJECT_ID (the Cloud project ID string, not the numeric project number). Do not commit these properties.
5. Deploy as a Web app, execute as the user accessing it, access Only myself. Authorize the app when prompted and open its URL as that account. Do not deploy as Anyone.
6. Test with noncustomer addresses, including a start and return location, a future Monday, delivery hours for both days, and stop time. Check Monday-only, overflow and unassigned routes, Google Maps navigation, and actual road conditions before operational use.

## Behavior and limitations
The planner uses Google geocoding and Google Route Optimization API, first with Monday only, then Monday and Tuesday if any stops are unassigned. A Tuesday fixed cost discourages using the second day but does not prove that the absolute maximum number of stops will be assigned to Monday. The solver uses provisional cost weights, traffic estimates and a time limit, not a guarantee of a globally optimal route. Each day starts and ends at the configured locations. Opening a stop in Google Maps uses the driver's current location. The pilot accepts 1–36 manually entered addresses per run and allows 3 planning runs per Central calendar day (up to 6 optimization requests). Cloud quotas and budgets should also be configured. Live Google API and Google authorization have not been tested. No WooCommerce synchronization, saved route, delivery confirmation, photo proof or automated notification is implemented here yet; the existing files are unchanged.
