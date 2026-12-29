/** @odoo-module **/
/* global QUnit */

import {
    getManualLineInitialQuantity,
    lotIdForName,
    matchesProductSearch,
} from "@barcode_stock_unexpected_product/js/screens/product_selector_screen_patch.esm";
import {BarcodeScannerState} from "@barcode_stock/js/services/barcode_scanner_state.esm";
import {PickingScreen} from "@barcode_stock/js/screens/picking_screen.esm";
import {ProductSelectorScreen} from "@barcode_stock/js/screens/product_selector_screen.esm";
import {isManualLineEligible} from "@barcode_stock_unexpected_product/js/screens/picking_screen_patch.esm";

QUnit.module("BarcodeStockUnexpectedProduct", () => {
    QUnit.test(
        "manual line search matches name, internal reference, and barcode",
        (assert) => {
            const product = {name: "Widget", default_code: "W-01", barcode: "12345"};
            assert.strictEqual(matchesProductSearch(product, "widget"), true);
            assert.strictEqual(matchesProductSearch(product, "w-01"), true);
            assert.strictEqual(matchesProductSearch(product, "12345"), true);
            assert.strictEqual(matchesProductSearch(product, "missing"), false);
        }
    );

    QUnit.test(
        "manual line eligibility is restricted to permitted internal transfers",
        (assert) => {
            assert.strictEqual(isManualLineEligible("internal", true), true);
            assert.strictEqual(isManualLineEligible("incoming", true), false);
            assert.strictEqual(isManualLineEligible("outgoing", true), false);
            assert.strictEqual(isManualLineEligible("internal", false), false);
        }
    );

    QUnit.test(
        "manual selection calls the pending-demand RPC and reloads the picking",
        async (assert) => {
            const calls = [];
            const backs = [];
            const mock = {
                props: {params: {mode: "manual_line", pickingId: 7, reloadToken: 9}},
                state: {selectedProduct: {id: 11}, qty: 2.5, lotId: "13"},
                inventory: {
                    call: async (...args) => {
                        calls.push(args);
                        return {move_id: 42};
                    },
                    notify: () => undefined,
                },
                store: {goBack: (params) => backs.push(params)},
            };
            await ProductSelectorScreen.prototype.confirmSelection.call(mock);
            assert.deepEqual(calls, [
                [
                    "stock.picking",
                    "barcode_scanner_add_manual_line_to_picking",
                    [7, 11, 2.5, 13, false],
                ],
            ]);
            assert.strictEqual(backs[0].focusMoveId, 42);
            assert.strictEqual(backs[0].added, undefined);
        }
    );

    QUnit.test(
        "unlisted GS1 product passes normalized quantity and lot to the selector",
        async (assert) => {
            const navigations = [];
            const searchDomains = [];
            const screen = Object.assign(Object.create(PickingScreen.prototype), {
                props: {pickingId: 7, listParams: {activeTab: "todo"}},
                state: {
                    picking: {id: 7},
                    moves: [],
                    pickingTypeCode: "internal",
                    pickingTypeAllowInsertNewLine: true,
                },
                barcodeScannerState: {
                    applyScanResult: (scan) => {
                        assert.strictEqual(scan.quantity, 2.5);
                        assert.strictEqual(scan.lot, "LOT-GS1");
                        return {
                            candidates: [],
                            product: "1234567890123",
                            quantity: 2.5,
                            lotName: "LOT-GS1",
                        };
                    },
                },
                inventory: {
                    searchRead: async (model, domain) => {
                        searchDomains.push(domain);
                        return [{id: 11, display_name: "Widget", tracking: "lot"}];
                    },
                },
                store: {navigate: (...args) => navigations.push(args)},
            });

            await PickingScreen.prototype.handleBarcode.call(screen, "GS1-CODE", {
                quantity: 2.5,
                lot: "LOT-GS1",
            });

            // The search is restricted to storable products and includes the GS1 code.
            assert.ok(
                searchDomains[0].some(
                    (leaf) =>
                        Array.isArray(leaf) &&
                        leaf[0] === "type" &&
                        leaf[1] === "=" &&
                        leaf[2] === "product"
                ),
                "lookup restricts to storable products"
            );
            assert.ok(
                searchDomains[0].some(
                    (leaf) =>
                        Array.isArray(leaf) &&
                        leaf[1] === "=ilike" &&
                        leaf[2] === "1234567890123"
                ),
                "the GS1 product code is part of the search domain"
            );
            assert.strictEqual(navigations[0][0], "product_selector");
            assert.strictEqual(navigations[0][1].scannedQuantity, 2.5);
            assert.strictEqual(navigations[0][1].scannedLotName, "LOT-GS1");
            assert.strictEqual(navigations[0][1].autoPick, true);
        }
    );

    QUnit.test(
        "scanning internal reference of a planned product matches existing move first",
        async (assert) => {
            const navigations = [];
            const openedMoves = [];
            const plannedMove = {
                id: 55,
                product_id: [11, "[W-01] Widget"],
                quantity: 5,
                qty_remaining: 5,
            };
            const screen = Object.assign(Object.create(PickingScreen.prototype), {
                props: {pickingId: 7, listParams: {activeTab: "todo"}},
                state: {
                    picking: {id: 7},
                    moves: [plannedMove],
                    pickingTypeCode: "internal",
                    pickingTypeAllowInsertNewLine: true,
                },
                barcodeScannerState: {
                    applyScanResult: () => ({
                        candidates: [],
                        product: "W-01",
                        quantity: 1,
                        lotName: null,
                    }),
                },
                inventory: {
                    searchRead: async (model, domain) => {
                        const isDefaultCode = domain.some(
                            (leaf) => Array.isArray(leaf) && leaf[0] === "default_code"
                        );
                        return isDefaultCode
                            ? [{id: 11, display_name: "Widget", tracking: "none"}]
                            : [];
                    },
                },
                openMoveForProduct: async (code, move, opts) => {
                    openedMoves.push({code, move, opts});
                },
                store: {navigate: (...args) => navigations.push(args)},
            });

            await PickingScreen.prototype.handleBarcode.call(screen, "W-01");

            assert.strictEqual(
                navigations.length,
                0,
                "must not open product_selector to create a second move"
            );
            assert.strictEqual(openedMoves.length, 1);
            assert.strictEqual(openedMoves[0].code, "W-01");
            assert.strictEqual(openedMoves[0].move.id, 55);
            assert.deepEqual(openedMoves[0].opts, {qty: 1});
        }
    );

    QUnit.test(
        "flag-off unknown scan avoids extra product lookups and warns via base handler",
        async (assert) => {
            let searchCount = 0;
            const warnings = [];
            const screen = Object.assign(Object.create(PickingScreen.prototype), {
                props: {pickingId: 7},
                state: {
                    picking: {id: 7},
                    moves: [],
                    pickingTypeCode: "internal",
                    pickingTypeAllowInsertNewLine: false,
                },
                barcodeScannerState: {
                    applyScanResult: () => ({
                        candidates: [],
                        product: "UNKNOWN",
                        quantity: 1,
                        lotName: null,
                    }),
                },
                inventory: {
                    searchRead: async () => {
                        searchCount++;
                        return [];
                    },
                },
                setLastScanContext: () => undefined,
                feedback: {
                    warning: (opts) => warnings.push(opts.message),
                },
            });

            await PickingScreen.prototype.handleBarcode.call(screen, "UNKNOWN");

            assert.strictEqual(searchCount, 0);
            assert.strictEqual(warnings.length, 1);
            assert.ok(warnings[0].includes("not part of the current picking"));
        }
    );

    QUnit.test(
        "manual selector defaults to the GS1 quantity and selects its lot by name",
        async (assert) => {
            assert.strictEqual(
                getManualLineInitialQuantity({scannedQuantity: 2.5}),
                2.5
            );
            assert.strictEqual(getManualLineInitialQuantity({}), 1);
            const mock = {
                props: {
                    params: {
                        mode: "manual_line",
                        preselectProduct: 11,
                        scannedLotName: "LOT-GS1",
                    },
                },
                state: {
                    products: [],
                    search: "",
                    loading: true,
                    selectedProduct: null,
                    qty: getManualLineInitialQuantity({scannedQuantity: 2.5}),
                    lotId: false,
                    lots: [],
                },
                inventory: {
                    searchRead: async (model) =>
                        model === "product.product"
                            ? [{id: 11, name: "Widget", tracking: "lot"}]
                            : [{id: 13, name: "LOT-GS1"}],
                },
            };

            await ProductSelectorScreen.prototype.loadProducts.call(mock);

            assert.strictEqual(mock.state.qty, 2.5);
            assert.strictEqual(mock.state.lotId, "13");
            assert.strictEqual(
                lotIdForName([{id: 13, name: "LOT-GS1"}], "LOT-GS1"),
                "13"
            );
        }
    );

    QUnit.test(
        "scanning another product in manual line mode only selects it and resets qty and lot",
        async (assert) => {
            const productA = {id: 11, name: "Product A", tracking: "lot"};
            const productB = {
                id: 22,
                name: "Product B",
                tracking: "none",
                barcode: "BAR-B",
            };
            let confirmCalls = 0;
            const selector = Object.assign(
                Object.create(ProductSelectorScreen.prototype),
                {
                    props: {params: {mode: "manual_line", pickingId: 7}},
                    state: {
                        products: [productA, productB],
                        search: "Product A",
                        selectedProduct: productA,
                        qty: 24,
                        lotId: "13",
                        lots: [{id: 13, name: "LOT-A"}],
                    },
                    inventory: {
                        searchRead: async (model) =>
                            model === "product.product" ? [productB] : [],
                        notify: () => undefined,
                    },
                    confirmSelection: async () => {
                        confirmCalls++;
                    },
                }
            );

            await ProductSelectorScreen.prototype.onBarcodeScanned.call(
                selector,
                "BAR-B"
            );

            assert.strictEqual(
                confirmCalls,
                0,
                "scanning B must not auto-confirm with A's quantity/lot"
            );
            assert.strictEqual(selector.state.selectedProduct.id, 22);
            assert.strictEqual(selector.state.search, "Product B");
            assert.strictEqual(selector.state.qty, 1);
            assert.strictEqual(selector.state.lotId, false);
            assert.deepEqual(selector.state.lots, []);
        }
    );

    QUnit.test(
        "scanning a tracked GS1 product in manual line mode selects it with its own qty and lot",
        async (assert) => {
            const productA = {id: 11, name: "Product A", tracking: "none"};
            const productB = {
                id: 22,
                name: "Product B",
                tracking: "lot",
                barcode: "0123456789012",
            };
            let confirmCalls = 0;
            const selector = Object.assign(
                Object.create(ProductSelectorScreen.prototype),
                {
                    props: {params: {mode: "manual_line", pickingId: 7}},
                    state: {
                        products: [productA, productB],
                        search: "Product A",
                        selectedProduct: productA,
                        qty: 24,
                        lotId: false,
                        lots: [],
                    },
                    inventory: {
                        searchRead: async (model) =>
                            model === "product.product"
                                ? [productB]
                                : [{id: 99, name: "LOT-B"}],
                        notify: () => undefined,
                    },
                    confirmSelection: async () => {
                        confirmCalls++;
                    },
                }
            );

            await ProductSelectorScreen.prototype.onBarcodeScanned.call(
                selector,
                "GS1-B",
                {
                    product: "0123456789012",
                    quantity: 3.5,
                    lot: "LOT-B",
                }
            );

            assert.strictEqual(confirmCalls, 0);
            assert.strictEqual(selector.state.selectedProduct.id, 22);
            assert.strictEqual(selector.state.qty, 3.5);
            assert.strictEqual(selector.state.lotId, "99");
        }
    );

    QUnit.test(
        "only manual-line mode uses the barcode-aware product filter",
        (assert) => {
            const product = {name: "Widget", default_code: "", barcode: "GS1-CODE"};
            const selector = Object.assign(
                Object.create(ProductSelectorScreen.prototype),
                {
                    props: {params: {mode: "manual_line"}},
                    state: {search: "GS1-CODE", products: [product]},
                }
            );
            assert.deepEqual(selector.filteredProducts, [product]);

            selector.props.params.mode = "quick_info_product";
            assert.deepEqual(selector.filteredProducts, []);
        }
    );

    QUnit.test(
        "manual selection keeps the screen open when the RPC fails",
        async (assert) => {
            let backCount = 0;
            let notifyCount = 0;
            const mock = {
                props: {params: {mode: "manual_line", pickingId: 7}},
                state: {selectedProduct: {id: 11}, qty: 1, lotId: false},
                inventory: {
                    call: async () => {
                        throw new Error("not available");
                    },
                    notify: () => notifyCount++,
                },
                store: {goBack: () => backCount++},
            };
            await ProductSelectorScreen.prototype.confirmSelection.call(mock);
            assert.strictEqual(backCount, 0);
            assert.strictEqual(notifyCount, 0);
        }
    );

    QUnit.test(
        "scanner state reset clears allow_insert_new_line and preloadPicking returns updated snapshot",
        async (assert) => {
            const orm = {
                searchRead: async (model) => {
                    if (model === "stock.picking") {
                        return [{id: 7, name: "INT/0001", picking_type_id: [3, "Int"]}];
                    }
                    return [];
                },
                read: async (model, ids, fields) => {
                    if (
                        model === "stock.picking.type" &&
                        fields.includes("allow_insert_new_line")
                    ) {
                        return [{id: 3, allow_insert_new_line: true}];
                    }
                    if (model === "stock.picking.type") {
                        return [
                            {
                                id: 3,
                                code: "internal",
                                use_existing_lots: false,
                                use_create_lots: false,
                            },
                        ];
                    }
                    return [];
                },
                call: async () => ({}),
            };
            const state = new BarcodeScannerState(orm);
            assert.strictEqual(state.pickingTypeAllowInsertNewLine, false);

            const snapshot = await state.preloadPicking(7);
            assert.strictEqual(snapshot.pickingTypeAllowInsertNewLine, true);
            assert.strictEqual(state.pickingTypeAllowInsertNewLine, true);

            state.reset();
            assert.strictEqual(state.pickingTypeAllowInsertNewLine, false);
            assert.strictEqual(
                state.getSnapshot().pickingTypeAllowInsertNewLine,
                false
            );
        }
    );
});
