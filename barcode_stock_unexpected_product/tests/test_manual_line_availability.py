# Copyright 2026 Binhex
# License AGPL-3.0 or later (https://www.gnu.org/licenses/agpl).

from unittest.mock import patch

from odoo.exceptions import UserError
from odoo.tests.common import TransactionCase


class TestManualLineAvailability(TransactionCase):
    @classmethod
    def setUpClass(cls):
        super().setUpClass()
        cls.origin = cls.env.ref("stock.stock_location_stock")
        cls.destination = cls.env["stock.location"].create(
            {
                "name": "Manual availability destination",
                "usage": "internal",
                "location_id": cls.origin.location_id.id,
                "company_id": cls.env.company.id,
            }
        )
        cls.picking_type = cls.env.ref("stock.picking_type_internal")
        cls._picking_type_allow_insert_new_line = cls.picking_type.allow_insert_new_line
        cls.picking_type.allow_insert_new_line = True

    @classmethod
    def tearDownClass(cls):
        cls.picking_type.write(
            {
                "allow_insert_new_line": cls._picking_type_allow_insert_new_line,
            }
        )
        super().tearDownClass()

    def test_insufficient_stock_does_not_create_move(self):
        product = self.env["product.product"].create(
            {"name": "Unavailable manual product", "type": "product"}
        )
        picking = self.env["stock.picking"].create(
            {
                "picking_type_id": self.picking_type.id,
                "location_id": self.origin.id,
                "location_dest_id": self.destination.id,
            }
        )
        with self.assertRaises(UserError):
            self.env["stock.picking"].barcode_scanner_add_manual_line_to_picking(
                picking.id, product.id, 1
            )
        self.assertFalse(picking.move_ids)

    def test_invalid_quantity_does_not_create_move(self):
        product = self.env["product.product"].create(
            {"name": "Invalid quantity product", "type": "product"}
        )
        picking = self.env["stock.picking"].create(
            {
                "picking_type_id": self.picking_type.id,
                "location_id": self.origin.id,
                "location_dest_id": self.destination.id,
            }
        )
        with self.assertRaises(UserError):
            self.env["stock.picking"].barcode_scanner_add_manual_line_to_picking(
                picking.id, product.id, 0
            )
        self.assertFalse(picking.move_ids)

    def test_empty_none_and_negative_quantities_do_not_create_move(self):
        product = self.env["product.product"].create(
            {"name": "Empty quantity product", "type": "product"}
        )
        self.env["stock.quant"]._update_available_quantity(product, self.origin, 5)
        picking = self.env["stock.picking"].create(
            {
                "picking_type_id": self.picking_type.id,
                "location_id": self.origin.id,
                "location_dest_id": self.destination.id,
            }
        )
        for bad_qty in (None, "", -2):
            with self.subTest(bad_qty=bad_qty), self.assertRaises(UserError):
                self.env["stock.picking"].barcode_scanner_add_manual_line_to_picking(
                    picking.id, product.id, bad_qty
                )
        self.assertFalse(picking.move_ids)

    def test_non_storable_product_is_rejected_as_unavailable(self):
        product = self.env["product.product"].create(
            {"name": "Consumable manual product", "type": "consu"}
        )
        picking = self.env["stock.picking"].create(
            {
                "picking_type_id": self.picking_type.id,
                "location_id": self.origin.id,
                "location_dest_id": self.destination.id,
            }
        )
        with self.assertRaises(UserError):
            self.env["stock.picking"].barcode_scanner_add_manual_line_to_picking(
                picking.id, product.id, 1
            )
        self.assertFalse(picking.move_ids)

    def test_concurrent_stock_depletion_during_reservation_raises_user_error(self):
        product = self.env["product.product"].create(
            {"name": "Concurrent stock product", "type": "product"}
        )
        self.env["stock.quant"]._update_available_quantity(product, self.origin, 2)
        picking = self.env["stock.picking"].create(
            {
                "picking_type_id": self.picking_type.id,
                "location_id": self.origin.id,
                "location_dest_id": self.destination.id,
            }
        )
        move_cls = type(self.env["stock.move"])
        original_reserve = move_cls._update_reserved_quantity

        def deplete_then_reserve(move, need, location_id, *args, **kwargs):
            self.env["stock.quant"]._update_available_quantity(product, self.origin, -2)
            return original_reserve(move, need, location_id, *args, **kwargs)

        with (
            patch.object(
                move_cls,
                "_update_reserved_quantity",
                autospec=True,
                side_effect=deplete_then_reserve,
            ) as mock_reserve,
            self.assertRaises(UserError),
        ):
            self.env["stock.picking"].barcode_scanner_add_manual_line_to_picking(
                picking.id, product.id, 2
            )
        mock_reserve.assert_called_once()
