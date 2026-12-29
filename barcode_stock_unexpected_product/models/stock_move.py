# Copyright 2026 Binhex
# License AGPL-3.0 or later (https://www.gnu.org/licenses/agpl).

from odoo import _, api, fields, models
from odoo.exceptions import AccessError


class StockMove(models.Model):
    _inherit = "stock.move"

    is_manually = fields.Boolean(
        string="Manually Added",
        default=False,
        copy=False,
        readonly=True,
        help="Technical flag for moves added via scanner.",
    )

    def _can_modify_is_manually(self):
        return self.env.su or self.env.user.has_group("stock.group_stock_manager")

    @api.model
    def _prepare_create_values(self, vals_list):
        vals_list = super()._prepare_create_values(vals_list)
        if not self._can_modify_is_manually() and any(
            vals.get("is_manually") for vals in vals_list
        ):
            raise AccessError(
                _(
                    "Only inventory managers can set the 'Manually Added' "
                    "flag on stock moves."
                )
            )
        return vals_list

    def write(self, vals):
        if "is_manually" in vals and not self._can_modify_is_manually():
            raise AccessError(
                _(
                    "Only inventory managers can modify the 'Manually Added' "
                    "flag on stock moves."
                )
            )
        return super().write(vals)
