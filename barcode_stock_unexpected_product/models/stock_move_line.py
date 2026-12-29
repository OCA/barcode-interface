# Copyright 2026 Binhex
# License AGPL-3.0 or later (https://www.gnu.org/licenses/agpl).

from odoo import _, fields, models
from odoo.exceptions import AccessError


class StockMoveLine(models.Model):
    _inherit = "stock.move.line"

    is_manually = fields.Boolean(
        related="move_id.is_manually",
        store=False,
        readonly=True,
        related_sudo=False,
    )

    def write(self, vals):
        if (
            "is_manually" in vals
            and not self.env["stock.move"]._can_modify_is_manually()
        ):
            raise AccessError(
                _(
                    "Only inventory managers can modify the 'Manually Added' "
                    "flag on stock moves."
                )
            )
        return super().write(vals)
