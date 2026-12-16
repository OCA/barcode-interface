/* @odoo-module */

import "@barcode_stock_picking_back2draft/js/picking_screen_patch.esm";
import "@barcode_stock_picking_back2draft/js/picking_list_screen_patch.esm";
import {Deferred, beforeEach, describe, expect, test} from "@odoo/hoot";
import {PickingListScreen} from "@barcode_stock/js/screens/picking_list_screen.esm";
import {PickingScreen} from "@barcode_stock/js/screens/picking_screen.esm";
import {barcodeApiService} from "@barcode_scanner/js/api.esm";
import {patchTranslations} from "@web/../tests/web_test_helpers";

const OPEN_DOMAIN = [
    ["picking_type_id.warehouse_id", "=", 7],
    ["picking_type_id.code", "=", "outgoing"],
    ["state", "not in", ["done", "cancel"]],
];

const CANCELED_DOMAIN = [
    ["picking_type_id.warehouse_id", "=", 7],
    ["picking_type_id.code", "=", "outgoing"],
    ["state", "=", "cancel"],
];

function makeInventory(orm, notifications) {
    return barcodeApiService.start(null, {
        orm,
        notification: {
            add: (message, options) =>
                notifications.push({
                    message: String.prototype.toString.call(message),
                    options,
                }),
        },
        dialog: {},
    });
}

function makePickingScreen(inventory) {
    const dialogs = [];
    const navigations = [];
    const screen = {
        state: {picking: {id: 42, state: "cancel"}},
        pickingId: 42,
        listParams: {warehouseId: 7},
        inventory,
        store: {navigate: (...args) => navigations.push(args)},
        dialog: {add: (dialogClass, props) => dialogs.push({dialogClass, props})},
    };
    return {screen, dialogs, navigations};
}

function makePickingListScreen(pickings = [], state = {}) {
    const screen = Object.create(PickingListScreen.prototype);
    screen.props = {params: {type: "outgoing", warehouseId: 7}};
    screen.allDefaults = {};
    screen.state = {
        pickings,
        moveStatsByPickingId: {},
        collapsedGroups: {},
        groupedPickings: {},
        groupByLevels: [],
        search: "",
        activeFilters: [],
        filterValues: {state: "all", date: null},
        stateLabels: {assigned: "Assigned", cancel: "Cancelled"},
        loading: true,
        savedDefault: null,
        openMenu: null,
        ...state,
    };
    screen.loadMoveStats = async () => ({});
    return screen;
}

describe("BarcodeStockPickingBack2Draft", () => {
    beforeEach(() => patchTranslations());

    test("resets a canceled picking after confirmation", async () => {
        const calls = [];
        const notifications = [];
        const inventory = makeInventory(
            {
                call: async (...args) => {
                    calls.push(args);
                    return true;
                },
            },
            notifications
        );
        const {screen, dialogs, navigations} = makePickingScreen(inventory);

        await PickingScreen.prototype.backToDraft.call(screen);

        expect(dialogs.length).toBe(1);
        await dialogs[0].props.confirm();
        expect(calls).toEqual([["stock.picking", "action_back_to_draft", [[42]], {}]]);
        expect(notifications).toEqual([
            {message: "Picking returned to draft.", options: {type: "success"}},
        ]);
        expect(navigations).toEqual([
            ["picking_list", {warehouseId: 7}, {clearHistory: true}],
        ]);
    });

    test("keeps the picking open after a safe RPC error and allows retry", async () => {
        let shouldFail = true;
        const calls = [];
        const notifications = [];
        const inventory = makeInventory(
            {
                call: async (...args) => {
                    calls.push(args);
                    if (shouldFail) {
                        throw Object.assign(new Error("Unsafe server detail"), {
                            data: {
                                name: "odoo.exceptions.AccessDenied",
                                message: "Unsafe server detail",
                                debug: "Sensitive traceback",
                            },
                        });
                    }
                    return true;
                },
            },
            notifications
        );
        const {screen, dialogs, navigations} = makePickingScreen(inventory);

        await PickingScreen.prototype.backToDraft.call(screen);
        await dialogs[0].props.confirm();

        expect(notifications).toEqual([
            {
                message: "An error occurred while calling the server.",
                options: {type: "danger"},
            },
        ]);
        expect(navigations).toEqual([]);
        expect(screen.state.picking.state).toBe("cancel");

        shouldFail = false;
        await PickingScreen.prototype.backToDraft.call(screen);
        await dialogs[1].props.confirm();

        expect(calls.length).toBe(2);
        expect(notifications).toEqual([
            {
                message: "An error occurred while calling the server.",
                options: {type: "danger"},
            },
            {message: "Picking returned to draft.", options: {type: "success"}},
        ]);
        expect(navigations).toEqual([
            ["picking_list", {warehouseId: 7}, {clearHistory: true}],
        ]);
    });

    test("does not ask nor call the action for a non-canceled picking", async () => {
        const calls = [];
        const dialogs = [];
        const screen = {
            state: {picking: {id: 42, state: "assigned"}},
            pickingId: 42,
            inventory: {call: async (...args) => calls.push(args)},
            store: {navigate: (...args) => args},
            dialog: {add: (dialogClass, props) => dialogs.push({dialogClass, props})},
        };

        await PickingScreen.prototype.backToDraft.call(screen);

        expect(dialogs).toEqual([]);
        expect(calls).toEqual([]);
    });

    test("only loads the open queue when the Cancelled filter is not active", async () => {
        const searches = [];
        const openPickings = [
            {id: 1, name: "OUT/001", state: "assigned"},
            {id: 2, name: "OUT/002", state: "confirmed"},
        ];
        const screen = makePickingListScreen();
        screen.inventory = {
            searchRead: async (...args) => {
                searches.push({domain: args[1], fields: args[2], options: args[3]});
                return openPickings;
            },
        };

        await PickingListScreen.prototype.loadPickings.call(screen);

        expect(searches).toEqual([
            {
                domain: OPEN_DOMAIN,
                fields: ["name", "partner_id", "scheduled_date", "state"],
                options: {order: "scheduled_date asc"},
            },
        ]);
        expect(screen.state.pickings).toEqual(openPickings);
        expect(screen.getMatchingPickings()).toEqual(openPickings);
        expect(screen.state.loading).toBe(false);
        expect(screen.headerSubtitle).toBe("2/2 visible · Delivery Orders");
        expect(
            Object.fromEntries(
                screen.summaryCards.map((card) => [card.key, card.value])
            )
        ).toEqual({open: 2, ready: 1, visible: 2});
    });

    test("loads and shows only cancelled pickings when the Cancelled filter is active", async () => {
        const searches = [];
        const canceledPickings = [
            {id: 9, name: "OUT/009", state: "cancel"},
            {id: 10, name: "OUT/010", state: "cancel"},
        ];
        const statsCalls = [];
        const screen = makePickingListScreen([], {
            activeFilters: ["state"],
            filterValues: {state: "cancel", date: null},
        });
        screen.inventory = {
            searchRead: async (...args) => {
                searches.push({domain: args[1], fields: args[2], options: args[3]});
                return canceledPickings;
            },
        };
        screen.loadMoveStats = async (pickings) => {
            statsCalls.push(pickings);
            return {9: {skuCount: 1}};
        };

        await PickingListScreen.prototype.loadPickings.call(screen);

        expect(searches).toEqual([
            {
                domain: CANCELED_DOMAIN,
                fields: ["name", "partner_id", "scheduled_date", "state"],
                options: {order: "scheduled_date asc"},
            },
        ]);
        expect(statsCalls).toEqual([canceledPickings]);
        expect(screen.state.pickings).toEqual(canceledPickings);
        expect(screen.state.moveStatsByPickingId).toEqual({9: {skuCount: 1}});
        expect(screen.getMatchingPickings()).toEqual(canceledPickings);
        expect(screen.headerSubtitle).toBe("2/2 visible · Delivery Orders");
        expect(
            Object.fromEntries(
                screen.summaryCards.map((card) => [card.key, card.value])
            )
        ).toEqual({open: 2, ready: 0, visible: 2});
    });

    test("loads the cancelled queue when the saved default selects Cancelled", async () => {
        const searches = [];
        const canceledPickings = [{id: 9, name: "OUT/009", state: "cancel"}];
        const screen = makePickingListScreen();
        screen.inventory = {
            read: async () => [
                {
                    barcode_default_filters: {
                        outgoing: {
                            activeFilters: ["state"],
                            filterValues: {state: "cancel"},
                        },
                    },
                },
            ],
            searchRead: async (...args) => {
                searches.push(args[1]);
                return canceledPickings;
            },
        };

        await PickingListScreen.prototype.loadDefaultFilter.call(screen);
        expect(screen.isCancelFilterActive()).toBe(true);
        expect(searches).toEqual([]);

        await PickingListScreen.prototype.loadPickings.call(screen);
        expect(searches).toEqual([CANCELED_DOMAIN]);
        expect(screen.state.pickings).toEqual(canceledPickings);
    });

    test("keeps the list rendered when cancelled pickings cannot be read", async () => {
        const notifications = [];
        const inventory = makeInventory(
            {
                searchRead: async () => {
                    throw Object.assign(new Error("Unsafe server detail"), {
                        data: {
                            name: "odoo.exceptions.AccessDenied",
                            message: "Unsafe server detail",
                            debug: "Sensitive traceback",
                        },
                    });
                },
            },
            notifications
        );
        const screen = makePickingListScreen([], {
            activeFilters: ["state"],
            filterValues: {state: "cancel", date: null},
        });
        screen.inventory = inventory;

        await PickingListScreen.prototype.loadPickings.call(screen);

        expect(notifications).toEqual([
            {
                message: "An error occurred while fetching data.",
                options: {type: "danger"},
            },
        ]);
        expect(screen.state.loading).toBe(false);
        expect(screen.state.pickings).toEqual([]);
        expect(screen.state.moveStatsByPickingId).toEqual({});
        expect(screen.getMatchingPickings()).toEqual([]);
        expect(screen.headerSubtitle).toBe("0/0 visible · Delivery Orders");
        expect(
            Object.fromEntries(
                screen.summaryCards.map((card) => [card.key, card.value])
            )
        ).toEqual({open: 0, ready: 0, visible: 0});
    });

    test("switches between open and cancelled queues as the state filter changes", async () => {
        const searches = [];
        const openPickings = [
            {id: 1, name: "OUT/001", state: "assigned"},
            {id: 2, name: "OUT/002", state: "confirmed"},
        ];
        const canceledPickings = [{id: 9, name: "OUT/009", state: "cancel"}];
        const screen = makePickingListScreen();
        screen.inventory = {
            searchRead: async (model, domain) => {
                searches.push(domain);
                return domain[2][1] === "=" ? canceledPickings : openPickings;
            },
        };

        await PickingListScreen.prototype.loadPickings.call(screen);
        expect(searches).toEqual([OPEN_DOMAIN]);

        await screen.setStateFilter("cancel");
        expect(searches).toEqual([OPEN_DOMAIN, CANCELED_DOMAIN]);
        expect(screen.state.pickings).toEqual(canceledPickings);
        expect(screen.getMatchingPickings()).toEqual(canceledPickings);

        // "all" delegates to removeFilter("state"): reload exactly once.
        await screen.setStateFilter("all");
        expect(searches).toEqual([OPEN_DOMAIN, CANCELED_DOMAIN, OPEN_DOMAIN]);
        expect(screen.state.pickings).toEqual(openPickings);

        await screen.setStateFilter("cancel");
        await screen.removeFilter("state");
        expect(searches.length).toBe(5);
        expect(searches.at(-1)).toEqual(OPEN_DOMAIN);
        expect(screen.state.pickings).toEqual(openPickings);

        await screen.setStateFilter("cancel");
        await screen.setDateFilter("today");
        expect(searches.length).toBe(6);
        await screen.clearFilters();
        expect(searches.length).toBe(7);
        expect(searches.at(-1)).toEqual(OPEN_DOMAIN);
        expect(screen.state.activeFilters).toEqual([]);
        expect(screen.state.pickings).toEqual(openPickings);

        await screen.setStateFilter("assigned");
        expect(searches.length).toBe(7);
        await screen.setFilterValue("state", "cancel");
        expect(searches.length).toBe(8);
        expect(searches.at(-1)).toEqual(CANCELED_DOMAIN);
        expect(screen.state.pickings).toEqual(canceledPickings);
        await screen.setFilterValue("state", "confirmed");
        expect(searches.length).toBe(9);
        expect(searches.at(-1)).toEqual(OPEN_DOMAIN);
        expect(screen.state.pickings).toEqual(openPickings);
    });

    test("ignores a late response from an outdated state filter", async () => {
        const requests = [];
        const screen = makePickingListScreen();
        screen.inventory = {
            searchRead: (model, domain) => {
                const deferred = new Deferred();
                requests.push({domain, deferred});
                return deferred;
            },
        };

        const initialLoad = PickingListScreen.prototype.loadPickings.call(screen);
        expect(requests.length).toBe(1);
        expect(requests[0].domain).toEqual(OPEN_DOMAIN);
        await requests[0].deferred.resolve([
            {id: 1, name: "OUT/001", state: "assigned"},
        ]);
        await initialLoad;
        expect(screen.state.pickings.map((picking) => picking.id)).toEqual([1]);

        const cancelLoad = screen.setStateFilter("cancel");
        expect(requests.length).toBe(2);
        expect(requests[1].domain).toEqual(CANCELED_DOMAIN);
        expect(screen.state.pickings).toEqual([]);
        const assignedLoad = screen.setStateFilter("assigned");
        expect(requests.length).toBe(3);
        expect(requests[2].domain).toEqual(OPEN_DOMAIN);

        await requests[2].deferred.resolve([
            {id: 2, name: "OUT/002", state: "assigned"},
            {id: 3, name: "OUT/003", state: "confirmed"},
        ]);
        await assignedLoad;
        expect(screen.state.pickings.map((picking) => picking.id)).toEqual([2, 3]);
        expect(screen.getMatchingPickings().map((picking) => picking.id)).toEqual([2]);

        await requests[1].deferred.resolve([{id: 9, name: "OUT/009", state: "cancel"}]);
        await cancelLoad;
        expect(screen.state.pickings.map((picking) => picking.id)).toEqual([2, 3]);
        expect(screen.getMatchingPickings().map((picking) => picking.id)).toEqual([2]);
        expect(screen.headerSubtitle).toBe("1/2 visible · Delivery Orders");
    });

    test("shows canceled pickings only for the explicit Cancelled filter", () => {
        const screen = makePickingListScreen([
            {id: 1, name: "OUT/001", state: "assigned"},
            {id: 2, name: "OUT/002", state: "cancel"},
        ]);
        screen.state.groupByLevels = ["state"];

        screen.computeGroups();
        expect(screen.filteredPickings.map((picking) => picking.id)).toEqual([1]);
        expect(Object.keys(screen.state.groupedPickings)).toEqual(["Assigned"]);

        screen.state.activeFilters = ["state"];
        screen.state.filterValues.state = "cancel";
        screen.computeGroups();
        expect(screen.filteredPickings.map((picking) => picking.id)).toEqual([2]);
        expect(Object.keys(screen.state.groupedPickings)).toEqual(["Cancelled"]);

        screen.state.filterValues.state = "all";
        screen.computeGroups();
        expect(screen.filteredPickings.map((picking) => picking.id)).toEqual([1]);

        screen.clearFilters();
        expect(screen.state.groupByLevels).toEqual(["state"]);
        expect(screen.filteredPickings.map((picking) => picking.id)).toEqual([1]);
        expect(Object.keys(screen.state.groupedPickings)).toEqual(["Assigned"]);
    });

    test("keeps other active filters and grouping while hiding canceled records", () => {
        // Fixed local dates converted to the UTC SQL format the ORM returns:
        // this keeps the custom-date comparison independent from timezone.
        const localDate = new Date(2026, 0, 15, 12, 0, 0);
        const nextLocalDate = new Date(localDate.getTime());
        nextLocalDate.setDate(nextLocalDate.getDate() + 1);
        const dateValue = (date) =>
            [
                date.getFullYear(),
                String(date.getMonth() + 1).padStart(2, "0"),
                String(date.getDate()).padStart(2, "0"),
            ].join("-");
        const ormDateTime = (date) => date.toISOString().slice(0, 19).replace("T", " ");
        const screen = makePickingListScreen([
            {
                id: 1,
                name: "OUT/001",
                state: "assigned",
                scheduled_date: ormDateTime(localDate),
            },
            {
                id: 2,
                name: "OUT/002",
                state: "assigned",
                scheduled_date: ormDateTime(nextLocalDate),
            },
            {
                id: 3,
                name: "OUT/003",
                state: "cancel",
                scheduled_date: ormDateTime(localDate),
            },
        ]);
        screen.state.activeFilters = ["date"];
        screen.state.filterValues.date = `custom:${dateValue(localDate)}`;
        screen.state.groupByLevels = ["state"];

        screen.computeGroups();

        expect(screen.filteredPickings.map((picking) => picking.id)).toEqual([1]);
        expect(Object.keys(screen.state.groupedPickings)).toEqual(["Assigned"]);

        screen.state.activeFilters = ["state", "date"];
        screen.state.filterValues.state = "cancel";
        screen.computeGroups();
        expect(screen.filteredPickings.map((picking) => picking.id)).toEqual([3]);
    });
});
