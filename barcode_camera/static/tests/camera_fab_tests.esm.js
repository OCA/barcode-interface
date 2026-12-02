/** @odoo-module **/
/* global QUnit */

import {Component, reactive, useState, xml} from "@odoo/owl";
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
 * @returns {Object} the button, the scans it sent and the dialogs it opened
 */
function cameraFab({reading = 1, hasReaders = true, dialog = () => undefined} = {}) {
    withCamera();
    const fab = Object.create(CameraFab.prototype);
    const scans = [];
    const dialogs = [];
    fab.env = {
        services: {
            dialog: {
                add(component, props, options) {
                    dialogs.push({component, props});
                    dialog(props, options);
                },
            },
        },
    };
    fab.readers = hasReaders ? {count: reading} : null;
    fab.barcode = {
        bus: {trigger: (name, payload) => scans.push({name, payload})},
        parseBarcode: (barcode) => ({type: "product", value: barcode}),
    };
    fab.state = {scanning: false};
    return {fab, scans, dialogs};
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
        "the button feeds the screens the codes the camera reads",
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
            const target = getFixture();
            const screen = await mount(AppScreen, target, {
                env,
                props: {onScan: (barcode) => scanned.push(barcode)},
            });
            // The barcode service of this series does not count the screens
            // reading scans: the button shows on every screen of the app.
            assert.containsOnce(target, ".barcode-camera-fab");
            const fab = target.querySelector(".barcode-camera-fab");
            assert.strictEqual(fab.getAttribute("aria-label"), "Camera scan");
            assert.strictEqual(fab.getAttribute("title"), "Camera scan");

            // A screen that reads scans receives what the camera read.
            screen.state.reading = true;
            await nextTick();
            await click(target.querySelector(".barcode-camera-fab"));
            await nextTick();
            assert.strictEqual(opened.length, 1);
            assert.strictEqual(opened[0], BarcodeDialog);
            assert.deepEqual(scanned, ["9501101020917"]);

            // The button stays on screens that read no scan: it is offered on
            // the whole app when the service cannot tell which screen reads.
            screen.state.reading = false;
            await nextTick();
            assert.containsOnce(target, ".barcode-camera-fab");
        }
    );

    QUnit.test(
        "the button follows the reader count when the service provides one",
        async (assert) => {
            withCamera();
            const readers = reactive({count: 0});
            registry.category("services").add(
                "barcodeScannerBarcode",
                {
                    start() {
                        return {
                            bus: {
                                addEventListener: () => undefined,
                                removeEventListener: () => undefined,
                            },
                            parseBarcode: () => null,
                            readers,
                        };
                    },
                },
                {force: true}
            );
            const env = await makeTestEnv();
            const target = getFixture();
            await mount(CameraFab, target, {env});
            assert.containsNone(target, ".barcode-camera-fab");

            readers.count = 1;
            await nextTick();
            assert.containsOnce(target, ".barcode-camera-fab");

            readers.count = 0;
            await nextTick();
            assert.containsNone(target, ".barcode-camera-fab");
        }
    );

    QUnit.test("the button follows the screens reading scans", (assert) => {
        assert.ok(cameraFab({reading: 1}).fab.isVisible);
        assert.notOk(cameraFab({reading: 0}).fab.isVisible);
    });

    QUnit.test("the button shows while the service counts no reader", (assert) => {
        const {fab} = cameraFab({reading: 0, hasReaders: false});
        assert.ok(fab.isVisible);
    });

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
            const {fab, scans} = cameraFab({
                dialog: (props, options) => options.onClose(),
            });
            await fab.onScanClick();
            assert.deepEqual(scans, []);
            assert.ok(fab.isVisible);
        }
    );

    QUnit.test("a camera error brings the button back", async (assert) => {
        const {fab, scans} = cameraFab({
            dialog: (props) => props.onError(new Error("NotAllowedError")),
        });
        await fab.onScanClick();
        assert.deepEqual(scans, []);
        assert.ok(fab.isVisible);
    });

    QUnit.test(
        "a refused camera keeps the button hidden until the dialog closes",
        async (assert) => {
            // The dialog shows the error itself and stays open; it never calls
            // the onError it is given.
            let close = null;
            const {fab, scans} = cameraFab({
                dialog: (props, options) => {
                    close = options.onClose;
                },
            });
            const scanning = fab.onScanClick();
            assert.notOk(fab.isVisible);
            close();
            await scanning;
            assert.deepEqual(scans, []);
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
