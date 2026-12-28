/** @odoo-module **/
/* global QUnit */

import {translatedTerms, translationLoaded} from "@web/core/l10n/translation";
import {InternalTransferScreen} from "@barcode_stock/js/screens/internal_transfer_screen.esm";

const LOTS = [
    {id: 21, name: "SN-0001"},
    {id: 22, name: "SN-0002"},
];

/**
 * An internal transfer screen without mounting it, whose lots for a product
 * arrive only when `resolveLots` is called: the scans made before that are
 * all waiting on the same request, as when a PDA reads a label twice.
 *
 * @returns {Object} the screen, its notifications and `resolveLots`
 */
function transferScreen() {
    const screen = Object.create(InternalTransferScreen.prototype);
    screen.state = {lines: []};
    screen.lotsCache = new Map();
    const notifications = [];
    screen.notification = {add: (message) => notifications.push(String(message))};
    let resolveLots = null;
    const lots = new Promise((resolve) => {
        resolveLots = resolve;
    });
    screen.fetchLots = () => lots;
    return {screen, notifications, resolveLots: () => resolveLots(LOTS)};
}

/**
 * Scan `times` times without waiting for any scan to finish, then let the
 * lots arrive and wait for them all.
 *
 * @param {Object} transfer screen helper returned by `transferScreen`
 * @param {Object} product product record
 * @param {Object|null} lot lot record, or null
 * @param {Number} [times=2] number of concurrent scans
 */
async function scanAtOnce({screen, resolveLots}, product, lot, times = 2) {
    const scans = [];
    for (let i = 0; i < times; i++) {
        scans.push(screen.addLine(product, lot?.id || null, lot?.name || null, 1));
    }
    resolveLots();
    await Promise.all(scans);
}

QUnit.module("BarcodeStock", (hooks) => {
    // `_t()` texts become strings only once translations are loaded.
    let translationsWereLoaded = false;
    hooks.beforeEach(() => {
        translationsWereLoaded = translatedTerms[translationLoaded];
        translatedTerms[translationLoaded] = true;
    });
    hooks.afterEach(() => {
        translatedTerms[translationLoaded] = translationsWereLoaded;
    });

    QUnit.test(
        "a serial scanned twice at once lands on a single line",
        async (assert) => {
            const transfer = transferScreen();
            const product = {id: 7, name: "Drill", tracking: "serial"};
            await scanAtOnce(transfer, product, LOTS[0]);
            assert.strictEqual(transfer.screen.state.lines.length, 1);
            assert.strictEqual(transfer.screen.state.lines[0].product_id, 7);
            assert.strictEqual(transfer.screen.state.lines[0].lot_id, 21);
            assert.strictEqual(transfer.screen.state.lines[0].qty, 1);
            assert.deepEqual(transfer.notifications, [
                "Serial number SN-0001 is already in this transfer.",
            ]);
            // Another serial of the same product still gets its own line.
            await transfer.screen.addLine(product, LOTS[1].id, LOTS[1].name, 1);
            const serials = transfer.screen.state.lines.map((line) => line.lot_id);
            assert.deepEqual(serials, [21, 22]);
        }
    );

    QUnit.test(
        "a lot scanned twice at once adds up on a single line",
        async (assert) => {
            const transfer = transferScreen();
            const product = {id: 7, name: "Flour", tracking: "lot"};
            await scanAtOnce(transfer, product, LOTS[0]);
            assert.strictEqual(transfer.screen.state.lines.length, 1);
            assert.strictEqual(transfer.screen.state.lines[0].product_id, 7);
            assert.strictEqual(transfer.screen.state.lines[0].lot_id, 21);
            assert.strictEqual(transfer.screen.state.lines[0].qty, 2);
            assert.deepEqual(transfer.screen.state.lines[0].lots, LOTS);
            assert.deepEqual(transfer.notifications, []);
        }
    );
});
