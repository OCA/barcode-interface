/** @odoo-module **/

import {
    barcodeMatchAnyDomain,
    barcodeMatchDomain,
} from "@barcode_scanner/js/utils/scan_match.esm";
import {ConfirmationDialog} from "@web/core/confirmation_dialog/confirmation_dialog";
import {PickingScreen} from "@barcode_stock/js/screens/picking_screen.esm";
import {_t} from "@web/core/l10n/translation";
import {patch} from "@web/core/utils/patch";

export function isManualLineEligible(pickingTypeCode, allowInsertNewLine) {
    return pickingTypeCode === "internal" && Boolean(allowInsertNewLine);
}

patch(PickingScreen.prototype, {
    get canAddManualLine() {
        return isManualLineEligible(
            this.state.pickingTypeCode,
            this.state.pickingTypeAllowInsertNewLine
        );
    },

    async loadData() {
        await super.loadData(...arguments);
        const snapshot = this.barcodeScannerState.getSnapshot();
        this.state.pickingTypeAllowInsertNewLine =
            snapshot.pickingTypeAllowInsertNewLine || false;
    },

    openManualLineSelector() {
        this.store.navigate("product_selector", {
            mode: "manual_line",
            pickingId: this.pickingId,
            pickingTypeCode: this.state.pickingTypeCode,
            listParams: this.listParams,
            reloadToken: Date.now(),
        });
    },

    deleteManualMove(moveId) {
        this.dialog.add(ConfirmationDialog, {
            title: _t("Confirm deletion"),
            body: _t("Are you sure you want to delete this manually added line?"),
            confirm: async () => {
                try {
                    await this.inventory.call(
                        "stock.picking",
                        "barcode_scanner_delete_manual_line",
                        [moveId]
                    );
                    this.inventory.notify(_t("Manual line deleted."), {
                        type: "success",
                    });
                    await this._reloadMoves();
                } catch {
                    // Shared api service already showed the failure to the operator.
                }
            },
        });
    },

    async _lookupStorableProductForScan(barcode, parsedData, normalized) {
        // Look the product up with every code the scan carries: a GS1 label
        // states its GTIN in ``parsedData``, not in the raw barcode string.
        // Restrict to storable products (``type=product`` in 17.0) to match
        // what the manual-line selector loads.
        const candidates = [
            ...(parsedData?.productCodes || []),
            normalized.product,
            barcode,
        ];
        const productDomain = barcodeMatchAnyDomain(candidates);
        let products = productDomain
            ? await this.inventory.searchRead(
                  "product.product",
                  [["type", "=", "product"], ...productDomain],
                  ["display_name", "tracking"]
              )
            : [];
        if (!products.length) {
            // Operators sometimes scan the internal reference instead.
            const altDomain = barcodeMatchDomain(barcode, "default_code");
            products = altDomain
                ? await this.inventory.searchRead(
                      "product.product",
                      [["type", "=", "product"], ...altDomain],
                      ["display_name", "tracking"]
                  )
                : [];
        }
        return products[0] || null;
    },

    _findExistingMoveForProduct(productId) {
        const matchingMoves = (this.state.moves || []).filter(
            (move) => move.product_id?.[0] === productId
        );
        return (
            matchingMoves.find((move) => (move.qty_remaining ?? 1) > 0) ||
            matchingMoves[0] ||
            null
        );
    },

    async _openExistingMoveFromScan(move, product, barcode, normalized, payload) {
        const source = payload?.source || "hardware";
        if (
            product.tracking !== "none" &&
            normalized.lotName &&
            typeof this.handleScannedLot === "function"
        ) {
            const lot =
                normalized.lot ||
                this.barcodeScannerState?.getLot?.(product.id, normalized.lotName) ||
                null;
            await this.handleScannedLot(move, {...normalized, lot}, source);
            return;
        }
        await this.openMoveForProduct(barcode, move, {qty: normalized.quantity});
        if (source === "camera") {
            this.feedback?.success();
        }
    },

    async handleBarcode(barcode, parsedData = null, payload = {}) {
        const normalized = this.barcodeScannerState.applyScanResult({
            barcode,
            ...(parsedData || {}),
        });
        if (!normalized.candidates.length) {
            if (!this.canAddManualLine || !this.state.picking?.id) {
                return super.handleBarcode(...arguments);
            }
            const product = await this._lookupStorableProductForScan(
                barcode,
                parsedData,
                normalized
            );
            if (!product) {
                return super.handleBarcode(...arguments);
            }
            const existingMove = this._findExistingMoveForProduct(product.id);
            if (existingMove) {
                await this._openExistingMoveFromScan(
                    existingMove,
                    product,
                    barcode,
                    normalized,
                    payload
                );
                return;
            }
            // UX: open the selector pre-searched with the scanned product
            // so the operator sets the demand quantity (picked auto-fills).
            this.store.navigate("product_selector", {
                mode: "manual_line",
                pickingId: this.pickingId,
                pickingTypeCode: this.state.pickingTypeCode,
                listParams: this.listParams,
                reloadToken: Date.now(),
                preselectProduct: product.id,
                preselectBarcode: barcode,
                scannedQuantity: normalized.quantity,
                scannedLotName: normalized.lotName,
                autoPick: true,
            });
            return;
        }
        return super.handleBarcode(...arguments);
    },
});
