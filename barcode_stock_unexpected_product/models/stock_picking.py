# Copyright 2026 Binhex
# License AGPL-3.0 or later (https://www.gnu.org/licenses/agpl).

import math

from odoo import _, api, models
from odoo.exceptions import AccessError, UserError
from odoo.tools import float_compare, float_is_zero, float_round
from odoo.tools.misc import clean_context


class StockPicking(models.Model):
    _inherit = "stock.picking"

    @api.model
    def _barcode_scanner_check_manual_line_group(self):
        if not (self.env.su or self.env.user.has_group("stock.group_stock_user")):
            raise AccessError(
                _("Only inventory users can manage manual scanner lines.")
            )

    @api.model
    def _barcode_scanner_validate_singleton_id(self, value, error_message):
        if not isinstance(value, int) or isinstance(value, bool) or value <= 0:
            raise UserError(error_message)
        return value

    @api.model
    def _barcode_scanner_parse_quantity(self, quantity):
        if isinstance(quantity, bool):
            raise UserError(_("Quantity must be a valid finite number."))
        try:
            qty = float(quantity if quantity is not None and quantity != "" else 0)
        except (TypeError, ValueError):
            raise UserError(_("Quantity must be a valid finite number.")) from None
        if not math.isfinite(qty):
            raise UserError(_("Quantity must be a valid finite number."))
        return qty

    @api.model
    def _barcode_scanner_resolve_manual_line_lot(self, lot_id):
        if not lot_id:
            return False
        if isinstance(lot_id, bool):
            raise UserError(_("The selected lot is not valid."))
        try:
            lot_id = int(lot_id)
        except (TypeError, ValueError):
            raise UserError(_("The selected lot is not valid.")) from None
        if lot_id <= 0:
            raise UserError(_("The selected lot is not valid."))
        lot = self.env["stock.lot"].browse(lot_id).exists()
        if not lot:
            raise UserError(_("The selected lot is not valid."))
        return lot

    @api.model
    def barcode_scanner_add_manual_line_to_picking(
        self, picking_id, product_id, quantity, lot_id=False, auto_pick=False
    ):
        """Create or reserve pending demand from the PickingScreen."""
        self._barcode_scanner_check_manual_line_group()
        self.check_access_rights("write")
        Move = self.env["stock.move"]
        Move.check_access_rights("create")
        Move.check_access_rights("write")

        picking_id = self._barcode_scanner_validate_singleton_id(
            picking_id, _("The picking no longer exists.")
        )
        product_id = self._barcode_scanner_validate_singleton_id(
            product_id, _("One of the selected products no longer exists.")
        )
        qty = self._barcode_scanner_parse_quantity(quantity)

        picking = self.browse(picking_id).exists()
        if not picking:
            raise UserError(_("The picking no longer exists."))
        picking.check_access_rule("write")
        if picking.state in ("done", "cancel"):
            raise UserError(_("This picking can no longer be changed."))
        picking_type = picking.picking_type_id
        if picking_type.code != "internal" or not picking_type.allow_insert_new_line:
            raise UserError(
                _(
                    "Adding a new product line from the scanner is not allowed "
                    "for this operation type."
                )
            )

        product = self.env["product.product"].browse(product_id).exists()
        if not product:
            raise UserError(_("One of the selected products no longer exists."))
        rounding = product.uom_id.rounding
        if float_compare(qty, 0.0, precision_rounding=rounding) <= 0:
            raise UserError(
                _(
                    "Quantity must be greater than zero for product %(name)s.",
                    name=product.display_name,
                )
            )

        source = picking.location_id
        destination = picking.location_dest_id

        # Serialize additions to this picking so the manual-move lookup and
        # subsequent create-or-merge of a move cannot race.
        self.env.cr.execute(
            "SELECT id FROM stock_picking WHERE id = %s FOR UPDATE", (picking.id,)
        )

        lot = self._barcode_scanner_resolve_manual_line_lot(lot_id)
        if product.tracking != "none" and not lot:
            raise UserError(
                _("A valid lot or serial number is required for this product.")
            )
        if lot and lot.product_id != product:
            raise UserError(_("The selected lot is not valid for this product."))
        if lot and lot.company_id and lot.company_id != picking.company_id:
            raise UserError(_("The selected lot is not valid for this company."))
        if product.tracking == "serial" and not float_is_zero(
            qty - 1.0, precision_rounding=rounding
        ):
            raise UserError(
                _("A serial-tracked product must be added one unit per line.")
            )
        if product.tracking == "none":
            lot = False

        available = self.env["stock.quant"]._get_available_quantity(
            product, source, lot_id=lot or None, strict=False
        )
        if float_compare(available, qty, precision_rounding=rounding) < 0:
            raise UserError(
                _(
                    "There is not enough available stock for product %(name)s.",
                    name=product.display_name,
                )
            )

        move = Move.search(
            [
                ("picking_id", "=", picking.id),
                ("product_id", "=", product.id),
                ("is_manually", "=", True),
                ("state", "not in", ("done", "cancel")),
            ],
            limit=1,
        )
        if move:
            move.product_uom_qty = float_round(
                move.product_uom_qty + qty, precision_rounding=rounding
            )
        else:
            move = Move.create(
                {
                    "name": product.display_name,
                    "product_id": product.id,
                    "product_uom_qty": qty,
                    "product_uom": product.uom_id.id,
                    "state": "confirmed",
                    "picking_id": picking.id,
                    "location_id": source.id,
                    "location_dest_id": destination.id,
                    "company_id": picking.company_id.id,
                }
            )
            # Mark provenance under sudo() after validating picking write
            # access and operation-type authorization above; direct writes to
            # is_manually are restricted to inventory managers.
            su_env = self.env(context=clean_context(self.env.context), su=True)
            move.with_env(su_env).write({"is_manually": True})

        taken = move._update_reserved_quantity(
            qty, source, lot_id=lot or None, strict=False
        )
        if float_compare(taken, qty, precision_rounding=rounding) < 0:
            raise UserError(
                _(
                    "There is not enough available stock for product %(name)s.",
                    name=product.display_name,
                )
            )
        if auto_pick:
            self._barcode_scanner_auto_pick_manual_line(move, product, lot, qty)
        return {
            "move_id": move.id,
            "product_id": product.id,
            "quantity": qty,
            "name": product.name,
            "picked": bool(auto_pick),
        }

    def _barcode_scanner_auto_pick_manual_line(self, move, product, lot, quantity):
        rounding = product.uom_id.rounding
        remaining = float_round(quantity, precision_rounding=rounding)
        lines = move.move_line_ids.filtered(
            lambda line: line.product_id == product and (not lot or line.lot_id == lot)
        )
        for line in lines:
            if float_is_zero(remaining, precision_rounding=rounding):
                break
            unpicked = float_round(
                line.quantity - line.qty_picked, precision_rounding=rounding
            )
            if float_compare(unpicked, 0.0, precision_rounding=rounding) <= 0:
                continue
            to_pick = min(remaining, unpicked)
            line.qty_picked = float_round(
                line.qty_picked + to_pick, precision_rounding=rounding
            )
            remaining = float_round(remaining - to_pick, precision_rounding=rounding)

    @api.model
    def barcode_scanner_delete_manual_line(self, move_id):
        """Delete a manually added line (is_manually) from the PickingScreen."""
        self._barcode_scanner_check_manual_line_group()
        Move = self.env["stock.move"]
        Move.check_access_rights("read")
        Move.check_access_rights("write")
        self.check_access_rights("write")

        move_id = self._barcode_scanner_validate_singleton_id(
            move_id, _("The move no longer exists.")
        )
        move = Move.browse(move_id).exists()
        if not move:
            raise UserError(_("The move no longer exists."))
        move.check_access_rule("read")
        move.check_access_rule("write")
        if not move.is_manually:
            raise UserError(_("Only manually added lines can be deleted."))
        picking = move.picking_id
        if not picking:
            raise UserError(
                _("Only manually added lines linked to a picking can be deleted.")
            )
        picking.check_access_rule("write")
        if picking.state in ("done", "cancel"):
            raise UserError(_("This picking can no longer be changed."))
        if move.state in ("done", "cancel"):
            raise UserError(_("A completed move cannot be deleted."))
        if not float_is_zero(
            move.quantity, precision_rounding=move.product_uom.rounding
        ):
            move._do_unreserve()
        # stock.group_stock_user lacks unlink ACL on stock.move (1,1,1,0);
        # elevate only unlink after verifying picking/move write access and
        # trusted is_manually provenance.
        su_env = self.env(context=clean_context(self.env.context), su=True)
        move.with_env(su_env).unlink()
        return {"deleted": True, "move_id": move_id}
