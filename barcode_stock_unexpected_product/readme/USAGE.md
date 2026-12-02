Enable it per operation type:

1. Go to **Inventory ▸ Configuration ▸ Operations Types** and open the
   internal transfer type you want.
2. On the **Barcode** tab, tick **Allow Adding New Product Lines from the
   Scanner**.

The setting only applies to internal operation types: receipts and
deliveries never allow adding new lines. It also gates composing an
internal transfer from the scanner's **Internal Transfer** screen, so a
type without the setting enabled keeps rejecting scanned products.

From then on, scanning a product that is not among the operation's
planned lines adds a new line for it, instead of rejecting the scan.
Where the setting is left off, the scanner keeps refusing products that
are not part of the operation, exactly as before.
