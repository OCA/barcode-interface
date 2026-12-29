Scrap damaged or lost goods directly from the Barcode scanner app.

The operator picks the internal location the goods are written off from, scans
them (with a GS1 parser installed, a GS1 label also gives its lot/serial and
piece count), sets
the quantities, chooses the scrap reasons and scraps. Each line becomes a
native `stock.scrap`, created and validated on the spot, so the stock leaves the
location for the scrap location exactly as it does from the back office.

This is a feature module on top of `barcode_scanner`: it registers its own
screens, scan handling and home-screen tile into the scanner core without
patching it, so you install only what you need.

On Odoo 17.0, this module provides its own copy of the 18.0 core model
`stock.scrap.reason.tag` (together with `stock.scrap.scrap_reason_tag_ids` and
its form view field), since scrap reason tags were introduced in Odoo 18.0
core. Keep this in mind when upgrading a 17.0 database to 18.0, as ownership of
that model and field moves to `stock`.
