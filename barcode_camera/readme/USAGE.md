Install ``barcode_camera`` next to a feature module such as ``barcode_stock``.

A camera button appears in the bottom-right corner of the barcode app: the home
screen, the picking list and picking, the move wizard, the selectors, and so on.
Tap it, point the camera at a barcode, and the scan is processed as if it came
from a hardware scanner. The codes read are the ones Odoo's scanner dialog
reads: EAN, UPC, Code 128, Code 39, ITF, QR, Data Matrix and the like.

There is nothing to register for that: a screen reads scans through the hooks of
``barcode_scanner`` (``useBarcodeHandler``), and the button shows on the screens
of the app. When the barcode service also counts the screens reading scans, the
button follows that count and hides where no scan is read.

The browser only gives access to the camera in a secure context (HTTPS or
localhost). Without it, like Odoo's own camera buttons, the button is not
shown, and hardware or manual scanning remain available.
