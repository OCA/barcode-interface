# Copyright 2026 Binhex
# License AGPL-3.0 or later (https://www.gnu.org/licenses/agpl).

from odoo.exceptions import AccessError, UserError
from odoo.tests.common import TransactionCase, new_test_user, tagged


@tagged("post_install", "-at_install")
class TestManualLineRegression(TransactionCase):
    @classmethod
    def setUpClass(cls):
        super().setUpClass()
        cls.env = cls.env(context=dict(cls.env.context, tracking_disable=True))
        cls.company = cls.env.company
        cls.other_company = cls.env["res.company"].create(
            {"name": "Other Manual Line Company"}
        )
        cls.origin = cls.env.ref("stock.stock_location_stock")
        cls.destination = cls.env["stock.location"].create(
            {
                "name": "Manual regression destination",
                "usage": "internal",
                "location_id": cls.origin.location_id.id,
                "company_id": cls.company.id,
            }
        )
        cls.picking_type = cls.env["stock.picking.type"].create(
            {
                "name": "Internal Manual Regression",
                "code": "internal",
                "sequence_code": "MREG",
                "warehouse_id": cls.origin.warehouse_id.id,
                "default_location_src_id": cls.origin.id,
                "default_location_dest_id": cls.destination.id,
                "allow_insert_new_line": True,
            }
        )
        cls.stock_user = new_test_user(
            cls.env,
            login="manual_line_stock_user",
            groups="stock.group_stock_user",
        )
        cls.other_company_stock_user = new_test_user(
            cls.env,
            login="manual_line_other_company_stock_user",
            groups="stock.group_stock_user",
            company_id=cls.other_company.id,
            company_ids=[(6, 0, [cls.other_company.id])],
        )
        cls.stock_manager = new_test_user(
            cls.env,
            login="manual_line_stock_manager",
            groups="stock.group_stock_manager",
        )
        cls.non_warehouse_user = new_test_user(
            cls.env,
            login="manual_line_non_warehouse_user",
            groups="base.group_user",
        )

    def _product(self, name="Manual regression product", tracking="none", qty=20):
        product = self.env["product.product"].create(
            {"name": name, "type": "product", "tracking": tracking}
        )
        if qty and tracking == "none":
            self.env["stock.quant"]._update_available_quantity(
                product, self.origin, qty
            )
        return product

    def _picking(self, picking_type=None):
        return self.env["stock.picking"].create(
            {
                "picking_type_id": (picking_type or self.picking_type).id,
                "location_id": self.origin.id,
                "location_dest_id": self.destination.id,
            }
        )

    def test_internal_transfer_from_scratch_allowed_with_flag_false(self):
        """Creating a brand-new internal transfer in the scanner is never
        blocked by allow_insert_new_line defaulting to False."""
        storage_type = self.env.ref("stock.picking_type_internal")
        previous = storage_type.allow_insert_new_line
        storage_type.allow_insert_new_line = False
        try:
            product = self._product(name="Scratch internal transfer product", qty=5)
            result = self.env["stock.picking"].action_barcode_scanner_internal_transfer(
                self.origin.id,
                self.destination.id,
                False,
                [{"product_id": product.id, "qty": 2, "lot_id": False}],
            )
            picking = self.env["stock.picking"].browse(result["picking_id"])
            self.assertEqual(picking.state, "done")
            self.assertEqual(
                sum(picking.move_line_ids.mapped("quantity")),
                2,
            )
        finally:
            storage_type.write({"allow_insert_new_line": previous})

    def test_auto_pick_only_picks_scanned_quantity_not_pending_reserved(self):
        """With 5 units pending from 'Add a line', scanning the same product
        and confirming 1 with auto_pick=True must pick only 1, not all 6."""
        product = self._product(name="Auto-pick delta product", qty=10)
        picking = self._picking()
        Picking = self.env["stock.picking"]

        first = Picking.barcode_scanner_add_manual_line_to_picking(
            picking.id, product.id, 5, auto_pick=False
        )
        second = Picking.barcode_scanner_add_manual_line_to_picking(
            picking.id, product.id, 1, auto_pick=True
        )

        self.assertEqual(first["move_id"], second["move_id"])
        move = self.env["stock.move"].browse(first["move_id"])
        self.assertEqual(move.product_uom_qty, 6)
        self.assertEqual(sum(move.move_line_ids.mapped("quantity")), 6)
        self.assertEqual(sum(move.move_line_ids.mapped("qty_picked")), 1)

        # Adding 2 more onto the partially picked open manual move merges cleanly.
        third = Picking.barcode_scanner_add_manual_line_to_picking(
            picking.id, product.id, 2, auto_pick=True
        )
        self.assertEqual(third["move_id"], move.id)
        self.assertEqual(move.product_uom_qty, 8)
        self.assertEqual(sum(move.move_line_ids.mapped("quantity")), 8)
        self.assertEqual(sum(move.move_line_ids.mapped("qty_picked")), 3)

    def test_auto_pick_tracked_lot_only_picks_scanned_quantity(self):
        """Lot-tracked manual line merges preserve pending unpicked quantity."""
        product = self._product(name="Auto-pick tracked product", tracking="lot", qty=0)
        lot = self.env["stock.lot"].create(
            {"name": "LOT-DELTA-1", "product_id": product.id}
        )
        self.env["stock.quant"]._update_available_quantity(
            product, self.origin, 10, lot_id=lot
        )
        picking = self._picking()
        Picking = self.env["stock.picking"]

        first = Picking.barcode_scanner_add_manual_line_to_picking(
            picking.id, product.id, 5, lot_id=lot.id, auto_pick=False
        )
        second = Picking.barcode_scanner_add_manual_line_to_picking(
            picking.id, product.id, 1, lot_id=lot.id, auto_pick=True
        )

        self.assertEqual(first["move_id"], second["move_id"])
        move = self.env["stock.move"].browse(first["move_id"])
        self.assertEqual(move.product_uom_qty, 6)
        self.assertEqual(sum(move.move_line_ids.mapped("quantity")), 6)
        self.assertEqual(sum(move.move_line_ids.mapped("qty_picked")), 1)

    def test_unreserve_and_add_more_preserves_accumulated_demand(self):
        """Adding 5, canceling reservation, and adding 2 more leaves demand
        at 7 rather than overwriting it with the reserved quantity (2)."""
        product = self._product(name="Demand preservation product", qty=10)
        picking = self._picking()
        Picking = self.env["stock.picking"]

        first = Picking.barcode_scanner_add_manual_line_to_picking(
            picking.id, product.id, 5
        )
        move = self.env["stock.move"].browse(first["move_id"])
        self.assertEqual(move.product_uom_qty, 5)

        picking.do_unreserve()
        self.assertEqual(move.product_uom_qty, 5)
        self.assertFalse(move.move_line_ids)

        second = Picking.barcode_scanner_add_manual_line_to_picking(
            picking.id, product.id, 2
        )
        self.assertEqual(second["move_id"], move.id)
        self.assertEqual(move.product_uom_qty, 7)
        self.assertEqual(sum(move.move_line_ids.mapped("quantity")), 2)

        # Picking/editing a move line must not overwrite the move's demand.
        move.move_line_ids[:1].write({"qty_picked": 1})
        self.assertEqual(move.product_uom_qty, 7)

    def test_cancelled_manual_move_is_not_reused(self):
        """Adding a manual line for a product whose previous manual move was
        cancelled must create a fresh move instead of mutating the cancelled one."""
        product = self._product(name="Cancelled manual move product", qty=10)
        other_product = self._product(name="Open planned move product", qty=5)
        picking = self._picking()
        self.env["stock.move"].create(
            {
                "name": other_product.display_name,
                "product_id": other_product.id,
                "product_uom_qty": 1,
                "product_uom": other_product.uom_id.id,
                "state": "confirmed",
                "picking_id": picking.id,
                "location_id": self.origin.id,
                "location_dest_id": self.destination.id,
                "company_id": self.company.id,
            }
        )
        Picking = self.env["stock.picking"]

        first = Picking.barcode_scanner_add_manual_line_to_picking(
            picking.id, product.id, 3
        )
        cancelled_move = self.env["stock.move"].browse(first["move_id"])
        cancelled_move._action_cancel()
        self.assertEqual(cancelled_move.state, "cancel")
        self.assertNotIn(picking.state, ("done", "cancel"))

        second = Picking.barcode_scanner_add_manual_line_to_picking(
            picking.id, product.id, 2
        )
        new_move = self.env["stock.move"].browse(second["move_id"])
        self.assertNotEqual(new_move.id, cancelled_move.id)
        self.assertEqual(new_move.product_uom_qty, 2)
        self.assertEqual(cancelled_move.state, "cancel")
        self.assertEqual(cancelled_move.product_uom_qty, 3)

    def test_stock_user_can_add_and_delete_manual_line(self):
        """A stock.group_stock_user operator can add and delete a manual line
        without hitting AccessError on stock.move unlink."""
        product = self._product(name="Stock user manual product", qty=5)
        picking = self._picking()
        quant_model = self.env["stock.quant"]
        available_before = quant_model._get_available_quantity(
            product, self.origin, strict=True
        )
        self.env.invalidate_all()

        Picking = self.env["stock.picking"].with_user(self.stock_user)
        result = Picking.barcode_scanner_add_manual_line_to_picking(
            picking.id, product.id, 2, auto_pick=True
        )
        move = self.env["stock.move"].browse(result["move_id"])
        self.assertTrue(move.is_manually)
        self.assertEqual(
            quant_model._get_available_quantity(product, self.origin, strict=True),
            available_before - 2,
        )

        self.env.invalidate_all()
        deleted = Picking.barcode_scanner_delete_manual_line(move.id)
        self.assertEqual(deleted, {"deleted": True, "move_id": move.id})
        self.assertFalse(move.exists())
        self.assertEqual(
            quant_model._get_available_quantity(product, self.origin, strict=True),
            available_before,
        )

    def test_stock_user_cannot_forge_is_manually_or_delete_planned_move(self):
        """A stock.group_stock_user cannot set is_manually=True via write,
        move-line write, create, or default_is_manually context, nor delete
        a planned move."""
        product = self._product(name="Planned move product", qty=5)
        picking = self._picking()
        planned_move = self.env["stock.move"].create(
            {
                "name": product.display_name,
                "product_id": product.id,
                "product_uom_qty": 3,
                "product_uom": product.uom_id.id,
                "picking_id": picking.id,
                "location_id": self.origin.id,
                "location_dest_id": self.destination.id,
                "company_id": self.company.id,
            }
        )
        planned_move._update_reserved_quantity(1, self.origin)
        planned_line = planned_move.move_line_ids[:1]
        self.assertTrue(planned_line)

        MoveAsUser = self.env["stock.move"].with_user(self.stock_user)
        PickingAsUser = self.env["stock.picking"].with_user(self.stock_user)
        self.env.invalidate_all()

        with self.assertRaises(AccessError):
            planned_move.with_user(self.stock_user).write({"is_manually": True})
        self.assertFalse(planned_move.is_manually)

        with self.assertRaises(AccessError):
            planned_line.with_user(self.stock_user).write({"is_manually": True})
        self.assertFalse(planned_move.is_manually)

        base_vals = {
            "name": product.display_name,
            "product_id": product.id,
            "product_uom_qty": 1,
            "product_uom": product.uom_id.id,
            "picking_id": picking.id,
            "location_id": self.origin.id,
            "location_dest_id": self.destination.id,
            "company_id": self.company.id,
        }
        with self.assertRaises(AccessError):
            MoveAsUser.create({**base_vals, "is_manually": True})
        self.assertEqual(picking.move_ids, planned_move)

        with self.assertRaises(AccessError):
            MoveAsUser.with_context(default_is_manually=True).create(base_vals)
        # Guard must reject before any SQL INSERT executes.
        self.assertEqual(picking.move_ids, planned_move)

        with self.assertRaises(UserError):
            PickingAsUser.barcode_scanner_delete_manual_line(planned_move.id)
        self.assertTrue(planned_move.exists())

    def test_cross_company_stock_user_cannot_add_or_delete_manual_line(self):
        product = self._product(name="Cross-company guard product", qty=5)
        picking = self._picking()
        result = self.env["stock.picking"].barcode_scanner_add_manual_line_to_picking(
            picking.id, product.id, 1
        )
        move = self.env["stock.move"].browse(result["move_id"])
        self.env.invalidate_all()

        PickingOtherCo = self.env["stock.picking"].with_user(
            self.other_company_stock_user
        )
        with self.assertRaises(AccessError):
            PickingOtherCo.barcode_scanner_add_manual_line_to_picking(
                picking.id, product.id, 1
            )
        with self.assertRaises(AccessError):
            PickingOtherCo.barcode_scanner_delete_manual_line(move.id)
        self.assertTrue(move.exists())

    def test_non_warehouse_user_cannot_add_or_delete_manual_line(self):
        product = self._product(name="Non-warehouse guard product", qty=5)
        picking = self._picking()
        result = self.env["stock.picking"].barcode_scanner_add_manual_line_to_picking(
            picking.id, product.id, 1
        )
        move = self.env["stock.move"].browse(result["move_id"])
        self.env.invalidate_all()

        PickingAsNonStock = self.env["stock.picking"].with_user(self.non_warehouse_user)
        with self.assertRaises(AccessError):
            PickingAsNonStock.barcode_scanner_add_manual_line_to_picking(
                picking.id, product.id, 1
            )
        # Access checks run before existence probing, even for missing IDs.
        with self.assertRaises(AccessError):
            PickingAsNonStock.barcode_scanner_add_manual_line_to_picking(
                999999999, product.id, 1
            )
        with self.assertRaises(AccessError):
            PickingAsNonStock.barcode_scanner_delete_manual_line(move.id)
        with self.assertRaises(AccessError):
            PickingAsNonStock.barcode_scanner_delete_manual_line(999999999)
        self.assertTrue(move.exists())

    def test_invalid_quantities_and_ids_raise_user_error(self):
        product = self._product(name="Input boundary product", qty=5)
        picking = self._picking()
        Picking = self.env["stock.picking"]

        for bad_qty in (
            "nan",
            float("nan"),
            float("inf"),
            float("-inf"),
            "abc",
            True,
            False,
            [],
        ):
            with self.subTest(bad_qty=bad_qty), self.assertRaises(UserError):
                Picking.barcode_scanner_add_manual_line_to_picking(
                    picking.id, product.id, bad_qty
                )

        for bad_id in (True, False, 0, -1, "1", [picking.id]):
            with self.subTest(bad_id=bad_id):
                with self.assertRaises(UserError):
                    Picking.barcode_scanner_add_manual_line_to_picking(
                        bad_id, product.id, 1
                    )
                with self.assertRaises(UserError):
                    Picking.barcode_scanner_add_manual_line_to_picking(
                        picking.id, bad_id, 1
                    )
                with self.assertRaises(UserError):
                    Picking.barcode_scanner_delete_manual_line(bad_id)

        self.assertFalse(picking.move_ids)

    def test_copy_manual_move_resets_is_manually(self):
        product = self._product(name="Copy manual move product", qty=5)
        picking = self._picking()
        result = self.env["stock.picking"].barcode_scanner_add_manual_line_to_picking(
            picking.id, product.id, 1
        )
        move = self.env["stock.move"].browse(result["move_id"])
        self.assertTrue(move.is_manually)
        copied = move.copy()
        self.assertFalse(copied.is_manually)

    def test_delete_missing_and_completed_move_are_rejected(self):
        Picking = self.env["stock.picking"]
        with self.assertRaises(UserError):
            Picking.barcode_scanner_delete_manual_line(999999999)

        product = self._product(name="Done move guard product", qty=5)
        picking = self._picking()
        result = Picking.barcode_scanner_add_manual_line_to_picking(
            picking.id, product.id, 1, auto_pick=True
        )
        move = self.env["stock.move"].browse(result["move_id"])
        self.env.flush_all()
        self.env.cr.execute(
            "UPDATE stock_move SET state = 'done' WHERE id = %s", [move.id]
        )
        move.invalidate_recordset(["state"])
        with self.assertRaises(UserError):
            Picking.barcode_scanner_delete_manual_line(move.id)

    def test_stock_manager_can_set_and_modify_is_manually(self):
        product = self._product(name="Manager manual flag product", qty=5)
        picking = self._picking()
        MoveAsManager = self.env["stock.move"].with_user(self.stock_manager)
        move = MoveAsManager.create(
            {
                "name": product.display_name,
                "product_id": product.id,
                "product_uom_qty": 2,
                "product_uom": product.uom_id.id,
                "picking_id": picking.id,
                "location_id": self.origin.id,
                "location_dest_id": self.destination.id,
                "company_id": self.company.id,
                "is_manually": True,
            }
        )
        self.assertTrue(move.is_manually)
        move.write({"is_manually": False})
        self.assertFalse(move.is_manually)
        move.write({"is_manually": True})
        self.assertTrue(move.is_manually)

        move._update_reserved_quantity(1, self.origin)
        line = move.move_line_ids[:1].with_user(self.stock_manager)
        # Manager passes the write guard without AccessError; the related
        # field is readonly=True so the underlying move flag remains True.
        line.write({"is_manually": False})
        self.assertTrue(move.is_manually)

    def test_missing_picking_and_product_raise_user_error(self):
        product = self._product(name="Missing ref product", qty=5)
        picking = self._picking()
        self.env.invalidate_all()
        PickingAsUser = self.env["stock.picking"].with_user(self.stock_user)
        with self.assertRaisesRegex(UserError, "picking no longer exists"):
            PickingAsUser.barcode_scanner_add_manual_line_to_picking(
                999999999, product.id, 1
            )
        with self.assertRaisesRegex(UserError, "products no longer exists"):
            PickingAsUser.barcode_scanner_add_manual_line_to_picking(
                picking.id, 999999999, 1
            )
        self.assertFalse(picking.move_ids)

    def test_cancelled_picking_rejects_add_and_delete(self):
        product = self._product(name="Cancelled picking product", qty=5)
        picking = self._picking()
        Picking = self.env["stock.picking"]
        result = Picking.barcode_scanner_add_manual_line_to_picking(
            picking.id, product.id, 1
        )
        move = self.env["stock.move"].browse(result["move_id"])
        picking.action_cancel()
        self.assertEqual(picking.state, "cancel")

        with self.assertRaises(UserError):
            Picking.barcode_scanner_add_manual_line_to_picking(
                picking.id, product.id, 1
            )
        with self.assertRaises(UserError):
            Picking.barcode_scanner_delete_manual_line(move.id)
        self.assertTrue(move.exists())

    def test_delete_standalone_manual_move_without_picking_is_rejected(self):
        product = self._product(name="Standalone manual move product", qty=5)
        standalone_move = (
            self.env["stock.move"]
            .with_user(self.stock_manager)
            .create(
                {
                    "name": product.display_name,
                    "product_id": product.id,
                    "product_uom_qty": 1,
                    "product_uom": product.uom_id.id,
                    "location_id": self.origin.id,
                    "location_dest_id": self.destination.id,
                    "company_id": self.company.id,
                    "is_manually": True,
                }
            )
        )
        self.assertFalse(standalone_move.picking_id)
        with self.assertRaises(UserError):
            self.env["stock.picking"].barcode_scanner_delete_manual_line(
                standalone_move.id
            )
        self.assertTrue(standalone_move.exists())

    def test_delete_unreserved_manual_move_skips_unreserve(self):
        product = self._product(name="Unreserved manual delete product", qty=5)
        picking = self._picking()
        PickingAsUser = self.env["stock.picking"].with_user(self.stock_user)
        result = PickingAsUser.barcode_scanner_add_manual_line_to_picking(
            picking.id, product.id, 2
        )
        move = self.env["stock.move"].browse(result["move_id"])
        picking.do_unreserve()
        self.assertEqual(move.quantity, 0)

        deleted = PickingAsUser.barcode_scanner_delete_manual_line(move.id)
        self.assertEqual(deleted, {"deleted": True, "move_id": move.id})
        self.assertFalse(move.exists())

    def test_auto_pick_multi_line_skips_fully_picked_and_stops_when_done(self):
        product = self._product(name="Multi-shelf auto-pick product", qty=0)
        Location = self.env["stock.location"]
        shelf_a = Location.create(
            {
                "name": "Shelf A",
                "usage": "internal",
                "location_id": self.origin.id,
                "company_id": self.company.id,
            }
        )
        shelf_b = Location.create(
            {
                "name": "Shelf B",
                "usage": "internal",
                "location_id": self.origin.id,
                "company_id": self.company.id,
            }
        )
        shelf_c = Location.create(
            {
                "name": "Shelf C",
                "usage": "internal",
                "location_id": self.origin.id,
                "company_id": self.company.id,
            }
        )
        Quant = self.env["stock.quant"]
        Quant._update_available_quantity(product, shelf_a, 1)
        Quant._update_available_quantity(product, shelf_b, 1)
        Quant._update_available_quantity(product, shelf_c, 3)

        picking = self._picking()
        Picking = self.env["stock.picking"]

        # Step 1: reserve 3 pending units across shelf_a, shelf_b and shelf_c.
        first = Picking.barcode_scanner_add_manual_line_to_picking(
            picking.id, product.id, 3, auto_pick=False
        )
        move = self.env["stock.move"].browse(first["move_id"])
        self.assertEqual(len(move.move_line_ids), 3)
        self.assertEqual(sum(move.move_line_ids.mapped("qty_picked")), 0)

        # Step 2: auto-pick 1 unit -> picks line 1 (shelf_a), then exits via
        # remaining == 0 (break) before touching line 2 or line 3.
        Picking.barcode_scanner_add_manual_line_to_picking(
            picking.id, product.id, 1, auto_pick=True
        )
        self.assertEqual(move.move_line_ids.mapped("qty_picked"), [1.0, 0.0, 0.0])

        # Step 3: auto-pick 1 more unit -> skips already-picked line 1
        # (continue), picks line 2 (shelf_b), and stops at line 3 (break).
        Picking.barcode_scanner_add_manual_line_to_picking(
            picking.id, product.id, 1, auto_pick=True
        )
        self.assertEqual(move.product_uom_qty, 5)
        self.assertEqual(len(move.move_line_ids), 3)
        self.assertEqual(sum(move.move_line_ids.mapped("quantity")), 5)
        self.assertEqual(move.move_line_ids.mapped("qty_picked"), [1.0, 1.0, 0.0])
