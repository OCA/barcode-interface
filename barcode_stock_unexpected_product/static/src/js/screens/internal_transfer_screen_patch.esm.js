/** @odoo-module **/

import {InternalTransferScreen} from "@barcode_stock/js/screens/internal_transfer_screen.esm";
import {_t} from "@web/core/l10n/translation";
import {patch} from "@web/core/utils/patch";

patch(InternalTransferScreen.prototype, {
    async isInsertNewLineAllowed() {
        const origin = this.state.origin_location?.id;
        const destination = this.state.destination_location?.id;
        if (!origin || !destination) {
            return true;
        }
        const result = await this.inventory.call(
            "stock.picking",
            "barcode_scanner_check_insert_new_line_allowed",
            [origin, destination]
        );
        if (result?.allowed === false) {
            this.notification.add(
                result.error || _t("Adding a new product line is not allowed."),
                {type: "warning"}
            );
            return false;
        }
        return true;
    },

    async addLine(product, lotId, lotName, qty) {
        // Only a brand-new line needs the operation-type permission: adding
        // quantity to a line that is already listed is not "inserting" one.
        // The merge itself is left to the base screen, which rounds the
        // quantity it may receive as text and splits serial products.
        const existing = this.state.lines.find(
            (l) => l.product_id === product.id && l.lot_id === lotId
        );
        if (!existing && !(await this.isInsertNewLineAllowed())) {
            return;
        }
        return super.addLine(product, lotId, lotName, qty);
    },
});
