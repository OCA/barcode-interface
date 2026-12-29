import {ConnectionLostError, RPCError} from "@web/core/network/rpc";
import {beforeEach, describe, expect, test} from "@odoo/hoot";
import {BarcodeScannerState} from "@barcode_stock/services/barcode_scanner_state.esm";
import {BarcodeScannerSync} from "@barcode_stock/services/barcode_scanner_sync.esm";
import {PickingScreen} from "@barcode_stock/components/picking_screen/picking_screen.esm";
import {patchTranslations} from "@web/../tests/web_test_helpers";

const CLOSED = "You cannot change the Scheduled Date on a done or cancelled transfer.";
const LOT_REFUSED = "The lot cannot be created.";
const LINE_REFUSED = "You cannot add a line to a done transfer.";
const OFFLINE = "couldn't be established";

/**
 * An error as Odoo answers what it refuses.
 *
 * @param {String} message what Odoo says
 * @returns {RPCError} the error
 */
function refusal(message) {
    const error = new RPCError(message);
    error.exceptionName = "odoo.exceptions.UserError";
    error.data = {name: "odoo.exceptions.UserError", message};
    return error;
}

/**
 * A sync service on picking 3, a reception whose move 5 brings product 7. The
 * server answers each write or creation with what `answer` returns for it, an
 * error being thrown; what reaches it lands in `sent`, what the operator is
 * told apart in `notified`, and each time the picking is read again in
 * `reloaded`, where it has no line nor lot yet, and its first date.
 *
 * @param {Function} [answer] the answer to a call, from its model and values
 * @returns {Object} the service, its state and what happened
 */
function syncWith(answer = () => null) {
    const sent = [];
    const notified = [];
    const reloaded = [];
    const reach = (model, target, values) => {
        sent.push([model, target, values]);
        const error = answer(model, values);
        if (error) {
            throw error;
        }
    };
    const orm = {
        write: async (model, ids, values) => {
            reach(model, ids[0], values);
            return true;
        },
        create: async (model, [values]) => {
            reach(model, "create", values);
            return [99];
        },
        searchRead: async () => [],
        read: async (model, ids) =>
            ids.map((id) => ({id, name: "LOT-1", product_id: [7, "Duck confit"]})),
    };
    const picking = {id: 3, scheduled_date: "2026-12-28 12:00:00", note: false};
    const state = new BarcodeScannerState(orm);
    Object.assign(state, {
        ready: true,
        activePickingId: 3,
        picking: {...picking},
        pickingTypeCode: "incoming",
        moves: [{id: 5, product_id: [7, "Duck confit"], quantity: 10}],
        productsById: {7: {id: 7, display_name: "Duck confit"}},
    });
    state.buildIndexes();
    state.preloadPicking = async (pickingId) => {
        reloaded.push(pickingId);
        state.picking = {...picking};
        state.lotsById = {};
        state.moveLines = [];
        state.buildIndexes();
    };
    const notification = {add: (message) => notified.push(message)};
    return {
        sync: new BarcodeScannerSync(orm, state, notification),
        state,
        sent,
        notified,
        reloaded,
    };
}

/**
 * A pick of 5 on move 5, on a lot to create when `lotName` is given.
 *
 * @param {String} [lotName] the lot
 * @returns {Object} what confirmMove takes
 */
function pick(lotName = false) {
    return {
        moveId: 5,
        pickingId: 3,
        productId: 7,
        qtyPicked: 5,
        lotName,
        createLot: Boolean(lotName),
    };
}

/**
 * A picking screen on picking 3, as loaded, without mounting it, on the sync
 * service given. What it asks the server lands in `sent`, what it tells the
 * operator in `notes`, with its kind.
 *
 * @param {BarcodeScannerSync} sync the sync service
 * @param {Array} sent where what reaches the server lands
 * @returns {PickingScreen} the screen
 */
function pickingScreen(sync, sent) {
    const screen = Object.create(PickingScreen.prototype);
    Object.assign(screen, {
        props: {pickingId: 3},
        notes: [],
        state: {picking: {id: 3, scheduled_date: "2026-12-28T12:00", note: false}},
        barcodeScannerSync: sync,
        barcodeScannerState: sync.state,
        inventory: {
            notify: (message, {type}) => screen.notes.push([type, message]),
            call: async (model, method) => {
                sent.push([model, method]);
                return true;
            },
        },
        store: {navigate: () => undefined},
        checkAnyMoveLineWithQty: () => true,
    });
    screen.savedPickingValues = screen.editablePickingValues();
    return screen;
}

describe("BarcodeStock", () => {
    beforeEach(() => patchTranslations());

    test("a write Odoo refuses is dropped, not sent before every later one", async () => {
        const {sync, state, sent, reloaded} = syncWith((model) =>
            model === "stock.picking" ? refusal(CLOSED) : null
        );
        await expect(
            sync.stagePicking({note: "<p>Dock 2</p>"}, {immediate: true})
        ).rejects.toThrow(CLOSED);
        expect(state.sync.queue).toEqual([]);
        expect(reloaded).toEqual([3]);

        // The next pick goes straight through, without the refused write.
        state.enqueueSyncOperation({
            type: "move_line_write",
            moveLineId: 7,
            values: {qty_picked: 1},
        });
        await sync.flush();
        expect(sent).toEqual([
            ["stock.picking", 3, {note: "<p>Dock 2</p>"}],
            ["stock.move.line", 7, {qty_picked: 1}],
        ]);
        expect(state.sync.queue).toEqual([]);
    });

    test("what is queued after a refused write is still sent", async () => {
        const {sync, state, sent} = syncWith((model) =>
            model === "stock.picking" ? refusal(CLOSED) : null
        );
        state.stagePickingUpdate({scheduled_date: "2026-12-28T12:00"});
        state.enqueueSyncOperation({
            type: "move_line_write",
            moveLineId: 7,
            values: {qty_picked: 1},
        });
        await expect(sync.flush()).rejects.toThrow(CLOSED);
        expect(sent).toEqual([
            ["stock.picking", 3, {scheduled_date: "2026-12-28 12:00:00"}],
            ["stock.move.line", 7, {qty_picked: 1}],
        ]);
        expect(state.sync.queue).toEqual([]);
        expect(state.sync.status).toBe("error");
    });

    test("a pick saved is not failed by the refusal of an older write", async () => {
        let online = false;
        const {sync, state, sent, notified} = syncWith((model) => {
            if (model !== "stock.picking") {
                return null;
            }
            return online ? refusal(CLOSED) : new ConnectionLostError("/web");
        });
        // A write kept while offline, refused once back online: the picking
        // was validated meanwhile.
        await expect(
            sync.stagePicking({note: "<p>Dock 2</p>"}, {immediate: true})
        ).rejects.toThrow(OFFLINE);
        online = true;

        await sync.confirmMove(pick());
        expect(notified).toEqual([CLOSED]);
        const lines = sent.filter(([model]) => model === "stock.move.line");
        expect(lines).toHaveLength(1);
        expect(lines[0][2].qty_picked).toBe(5);
        expect(state.sync.queue).toEqual([]);
    });

    test("after a lot Odoo refused to create, a retry creates it again", async () => {
        let refuse = true;
        const {sync, sent, reloaded} = syncWith((model) =>
            model === "stock.lot" && refuse ? refusal(LOT_REFUSED) : null
        );
        await expect(sync.confirmMove(pick("LOT-1"))).rejects.toThrow(LOT_REFUSED);
        // The line is not sent with the temporary id of the lot.
        expect(sent.map(([model]) => model)).toEqual(["stock.lot"]);
        expect(reloaded).toEqual([3]);

        refuse = false;
        await sync.confirmMove(pick("LOT-1"));
        const lots = sent.filter(([model]) => model === "stock.lot");
        const lines = sent.filter(([model]) => model === "stock.move.line");
        expect(lots).toHaveLength(2);
        expect(lines).toHaveLength(1);
        expect(lines[0][2]).toMatchObject({lot_id: 99, qty_picked: 5});
    });

    test("offline, what was not sent stays queued, and only that", async () => {
        let online = false;
        const {sync, state, sent} = syncWith((model, values) =>
            values.qty_picked === 2 && !online
                ? new ConnectionLostError("/web/dataset/call_kw")
                : null
        );
        state.enqueueSyncOperation({
            type: "move_line_create",
            tempId: -1,
            values: {move_id: 5, qty_picked: 1},
        });
        state.enqueueSyncOperation({
            type: "move_line_write",
            moveLineId: 7,
            values: {qty_picked: 2},
        });
        await expect(sync.flush()).rejects.toThrow(OFFLINE);
        expect(state.sync.queue.map((operation) => operation.type)).toEqual([
            "move_line_write",
        ]);

        online = true;
        await sync.flush();
        // The line went through before the connection dropped: sent again,
        // it would be created twice.
        expect(sent.filter(([, target]) => target === "create")).toHaveLength(1);
        expect(sent.filter(([, target]) => target === 7)).toHaveLength(2);
        expect(state.sync.queue).toEqual([]);
    });

    test("saving sends only what the operator changed", async () => {
        const {sync, sent} = syncWith();
        const screen = pickingScreen(sync, sent);
        expect(await screen.savePicking()).toBe(true);
        expect(sent).toEqual([]);

        screen.state.picking.note = "<p>Dock 2</p>";
        expect(await screen.savePicking()).toBe(true);
        expect(sent).toEqual([["stock.picking", 3, {note: "<p>Dock 2</p>"}]]);

        // Saved, it is not sent again.
        expect(await screen.savePicking()).toBe(true);
        expect(sent).toHaveLength(1);
    });

    test("a picking whose changes cannot be saved is not validated", async () => {
        const {sync, sent} = syncWith((model) =>
            model === "stock.picking" ? refusal(CLOSED) : null
        );
        const screen = pickingScreen(sync, sent);
        screen.state.picking.scheduled_date = "2026-12-29T08:00";
        await screen.validatePicking();
        expect(sent).toEqual([
            ["stock.picking", 3, {scheduled_date: "2026-12-29 08:00:00"}],
        ]);
        expect(screen.notes).toEqual([["danger", CLOSED]]);
        // The date shown is the one Odoo kept.
        expect(screen.state.picking.scheduled_date).toBe("2026-12-28T12:00");
        expect(screen.state.isValidating).toBe(false);
    });

    test("a pick kept while offline is sent before the picking is validated", async () => {
        let online = false;
        const {sync, sent} = syncWith(() =>
            online ? null : new ConnectionLostError("/web/dataset/call_kw")
        );
        await expect(sync.confirmMove(pick())).rejects.toThrow(OFFLINE);
        online = true;

        const screen = pickingScreen(sync, sent);
        await screen.validatePicking();
        // The first creation is the one tried offline.
        expect(sent.map(([model, target]) => [model, target])).toEqual([
            ["stock.move.line", "create"],
            ["stock.move.line", "create"],
            ["stock.picking", "button_validate"],
        ]);
    });

    test("after a refusal the screen shows what Odoo has, and why", async () => {
        let online = false;
        const {sync, sent, reloaded} = syncWith(() =>
            online
                ? refusal(LINE_REFUSED)
                : new ConnectionLostError("/web/dataset/call_kw")
        );
        await expect(sync.confirmMove(pick())).rejects.toThrow(OFFLINE);
        const screen = pickingScreen(sync, sent);
        await screen.loadData();
        expect(screen.state.moveLines).toHaveLength(1);

        // Still offline: the pick stays on screen, it is sent later.
        await screen.validatePicking();
        expect(screen.state.moveLines).toHaveLength(1);
        expect(reloaded).toEqual([]);

        // Back online, Odoo refuses it: it leaves the screen, read once.
        online = true;
        await screen.validatePicking();
        expect(screen.state.moveLines).toEqual([]);
        expect(reloaded).toEqual([3]);
        expect(screen.notes).toEqual([
            ["danger", "Error while saving"],
            ["danger", LINE_REFUSED],
        ]);
        expect(sent.map(([, target]) => target)).not.toInclude("button_validate");
    });
});
