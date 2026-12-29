/** @odoo-module **/
/* global QUnit */

import {Component, useState, xml} from "@odoo/owl";
import {
    click,
    getFixture,
    mount,
    nextTick,
    patchWithCleanup,
} from "@web/../tests/helpers/utils";
import {BarcodeDialog} from "@web/webclient/barcode/barcode_scanner";
import {CameraFab} from "@barcode_camera/js/camera_fab.esm";
import {barcodeAppWidgets} from "@barcode_scanner/js/registries.esm";
import {barcodeService} from "@barcode_scanner/js/barcode.esm";
import {browser} from "@web/core/browser/browser";
import {makeFakeDialogService} from "@web/../tests/helpers/mock_services";
import {makeTestEnv} from "@web/../tests/helpers/mock_env";
import {registerCleanup} from "@web/../tests/helpers/cleanup";
import {registry} from "@web/core/registry";
import {useBarcodeHandler} from "@barcode_scanner/js/hooks/use_barcode_handler.esm";

// A browser that can open the camera.
function withCamera() {
    patchWithCleanup(browser, {
        navigator: {mediaDevices: {getUserMedia: () => Promise.resolve()}},
    });
}

/**
 * A camera button, without mounting it, while `reading` screens read scans.
 * `dialog` plays the part of Odoo's scanner dialog: it gets the dialog's props
 * and options and answers the way the camera would. What the button feeds the
 * scanner bus lands in `scans`.
 *
 * @param {Object} [options] how the barcode service and the dialog behave
 * @returns {Object} the button, scans, dialogs and notifications it triggered
 */
function cameraFab({reading = 1, dialog = () => undefined} = {}) {
    withCamera();
    const fab = Object.create(CameraFab.prototype);
    const scans = [];
    const dialogs = [];
    const notifications = [];
    fab.env = {
        services: {
            dialog: {
                add(component, props, options) {
                    dialogs.push({component, props});
                    dialog(props, options);
                },
            },
            notification: {
                add(message, options) {
                    notifications.push({message, options});
                },
            },
        },
    };
    fab.readers = {count: reading};
    fab.barcode = {
        bus: {trigger: (name, payload) => scans.push({name, payload})},
        parseBarcode: (barcode) => ({type: "product", value: barcode}),
    };
    fab.state = {scanning: false};
    return {fab, scans, dialogs, notifications};
}

/**
 * What Odoo's dialog does once the camera reads a code: it closes itself, then
 * hands the code over.
 *
 * @param {String} code the code the camera reads
 * @returns {Function} a dialog `add` stand-in
 */
function readsCode(code) {
    return (props, options) => {
        options.onClose();
        props.onResult(code);
    };
}

// A screen of the app, with the camera button the app shell renders next to
// it. Whether it reads scans is up to `state.reading`.
class Reader extends Component {
    static template = xml`<div class="o-reader"/>`;
    static props = {onScan: Function};
    setup() {
        useBarcodeHandler({onScan: (barcode) => this.props.onScan(barcode)});
    }
}

class AppScreen extends Component {
    static template = xml`<Reader t-if="state.reading" onScan="props.onScan"/><CameraFab/>`;
    static components = {Reader, CameraFab};
    static props = {onScan: Function};
    setup() {
        this.state = useState({reading: false});
    }
}

QUnit.module("BarcodeCamera", () => {
    QUnit.test("the button joins the app through the widgets registry", (assert) => {
        assert.strictEqual(barcodeAppWidgets.get("camera_fab").component, CameraFab);
    });

    QUnit.test(
        "the button follows the screens reading scans, and feeds them",
        async (assert) => {
            withCamera();
            const opened = [];
            registry.category("services").add("barcodeScannerBarcode", barcodeService);
            registry.category("services").add(
                "dialog",
                makeFakeDialogService((component, props, options) => {
                    opened.push(component);
                    readsCode("9501101020917")(props, options);
                }),
                {force: true}
            );
            const scanned = [];
            const env = await makeTestEnv();
            registerCleanup(() => env.services.barcodeScannerBarcode.destroy());
            const target = getFixture();
            const screen = await mount(AppScreen, target, {
                env,
                props: {onScan: (barcode) => scanned.push(barcode)},
            });
            // The warehouse picker, say, reads no scan.
            assert.containsNone(target, ".barcode-camera-fab");

            // The screen counts once mounted; the button follows on the next render.
            screen.state.reading = true;
            await nextTick();
            await nextTick();
            assert.containsOnce(target, ".barcode-camera-fab");
            assert.strictEqual(env.services.barcodeScannerBarcode.readers.count, 1);
            const fab = target.querySelector(".barcode-camera-fab");
            assert.strictEqual(fab.getAttribute("aria-label"), "Camera scan");
            assert.strictEqual(fab.getAttribute("title"), "Camera scan");

            await click(fab);
            await nextTick();
            assert.deepEqual(opened, [BarcodeDialog]);
            assert.deepEqual(scanned, ["9501101020917"]);
            assert.containsOnce(target, ".barcode-camera-fab");

            screen.state.reading = false;
            await nextTick();
            await nextTick();
            assert.containsNone(target, ".barcode-camera-fab");
            assert.strictEqual(env.services.barcodeScannerBarcode.readers.count, 0);
        }
    );

    QUnit.test(
        "the button shows while the screen on display reads a scan",
        (assert) => {
            assert.ok(cameraFab({reading: 1}).fab.isVisible);
            assert.notOk(cameraFab({reading: 0}).fab.isVisible);
        }
    );

    QUnit.test("the button hides when the browser cannot open the camera", (assert) => {
        const {fab} = cameraFab();
        // Outside a secure context (plain HTTP) there is no mediaDevices at all.
        patchWithCleanup(browser, {navigator: {mediaDevices: undefined}});
        assert.notOk(fab.isVisible);
        patchWithCleanup(browser, {navigator: {mediaDevices: {}}});
        assert.notOk(fab.isVisible);
    });

    QUnit.test(
        "a code the camera reads is scanned like a hardware scan",
        async (assert) => {
            const {fab, scans, dialogs} = cameraFab({
                dialog: readsCode("9501101020917"),
            });
            await fab.onScanClick();
            assert.strictEqual(dialogs[0].component, BarcodeDialog);
            assert.strictEqual(dialogs[0].props.facingMode, "environment");
            assert.deepEqual(scans, [
                {
                    name: "barcode_scanned",
                    payload: {
                        barcode: "9501101020917",
                        parsed: {type: "product", value: "9501101020917"},
                        source: "camera",
                    },
                },
            ]);
            assert.notOk(fab.state.scanning);
        }
    );

    QUnit.test(
        "a dialog closed without a code brings the button back",
        async (assert) => {
            const {fab, scans, notifications} = cameraFab({
                dialog: (props, options) => options.onClose(),
            });
            await fab.onScanClick();
            assert.deepEqual(scans, []);
            assert.deepEqual(notifications, []);
            assert.ok(fab.isVisible);
        }
    );

    QUnit.test(
        "a camera error notifies the user and brings the button back",
        async (assert) => {
            const {fab, scans, notifications} = cameraFab({
                dialog: (props, options) => {
                    options.onClose();
                    props.onError(new Error("Could not start scanning."));
                },
            });
            await fab.onScanClick();
            assert.deepEqual(scans, []);
            assert.deepEqual(notifications, [
                {
                    message: "Could not start scanning.",
                    options: {type: "warning"},
                },
            ]);
            assert.ok(fab.isVisible);
        }
    );

    QUnit.test(
        "the button hides and ignores taps while the camera is open",
        async (assert) => {
            let read = null;
            const {fab, scans, dialogs} = cameraFab({
                dialog: (props, options) => {
                    read = readsCode("9501101020917").bind(null, props, options);
                },
            });
            const scanning = fab.onScanClick();
            assert.notOk(fab.isVisible);
            await fab.onScanClick();
            assert.strictEqual(dialogs.length, 1);
            read();
            await scanning;
            assert.strictEqual(scans.length, 1);
            assert.ok(fab.isVisible);
        }
    );
});
