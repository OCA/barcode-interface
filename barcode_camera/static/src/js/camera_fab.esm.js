/** @odoo-module **/
import {
    BarcodeDialog,
    isBarcodeScannerSupported,
} from "@web/webclient/barcode/barcode_scanner";
import {Component, useState} from "@odoo/owl";
import {barcodeAppWidgets} from "@barcode_scanner/js/registries.esm";
import {useService} from "@web/core/utils/hooks";

const SCAN_EVENT = "barcode_scanned";

/**
 * Open Odoo's scanner dialog on the back camera. Settles with the code read, or
 * with null once the dialog closes without one: closed by hand, or on a camera
 * error. (`scanBarcode` from `@web` stays pending when the dialog is closed by
 * hand, which would keep the button hidden for good.)
 *
 * @param {Object} env the environment of the component opening the dialog
 * @returns {Promise<String|null>} the code read, or null when none was read
 */
function readWithCamera(env) {
    return new Promise((resolve) => {
        env.services.dialog.add(
            BarcodeDialog,
            {
                facingMode: "environment",
                onResult: resolve,
                // The 17.0 dialog closes itself and leaves reporting the error
                // to the caller.
                onError: (error) => {
                    if (error?.message) {
                        env.services.notification.add(error.message, {type: "warning"});
                    }
                    resolve(null);
                },
            },
            {
                // The dialog closes itself before it hands over what it read:
                // let that result, which follows the close, win.
                onClose: () => Promise.resolve().then(() => resolve(null)),
            }
        );
    });
}

/**
 * A floating action button that opens the device camera to scan a barcode and
 * feeds it into the same event bus the hardware scanner uses, so the active
 * screen handles it identically.
 *
 * It plugs into the base app through the `barcode_app_widgets` registry — no
 * patching of BarcodeScannerApp.
 */
export class CameraFab extends Component {
    static template = "barcode_camera.CameraFab";
    static props = {};

    setup() {
        this.barcode = useService("barcodeScannerBarcode");
        // The screens reading scans right now, whichever module they come from.
        this.readers = useState(this.barcode.readers);
        this.state = useState({scanning: false});
    }

    get isVisible() {
        // Offered while the screen on display reads scans and, like Odoo's own
        // camera buttons, only when the browser can open the camera (HTTPS or
        // localhost, with getUserMedia).
        return (
            this.readers.count > 0 &&
            !this.state.scanning &&
            isBarcodeScannerSupported()
        );
    }

    async onScanClick() {
        if (this.state.scanning) {
            return;
        }
        this.state.scanning = true;
        try {
            const barcode = await readWithCamera(this.env);
            if (barcode) {
                this.barcode.bus.trigger(SCAN_EVENT, {
                    barcode,
                    parsed: this.barcode.parseBarcode(barcode),
                    source: "camera",
                });
            }
        } finally {
            this.state.scanning = false;
        }
    }
}

barcodeAppWidgets.add("camera_fab", {component: CameraFab});
