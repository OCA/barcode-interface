import {PickingListScreen} from "@barcode_stock/js/screens/picking_list_screen.esm";
import {patch} from "@web/core/utils/patch";

const CANCELED_STATE = "cancel";

/**
 * Track nested filter mutations (e.g. `setStateFilter("all")` delegates to
 * `removeFilter("state")`) so the queue is reloaded once, after the outermost
 * call has finished updating the filter state.
 *
 * @param {PickingListScreen} screen the patched screen
 */
function beginFilterMutation(screen) {
    if (!screen._filterMutationDepth) {
        screen._filterMutationDepth = 0;
        screen._cancelFilterBeforeMutation = screen.isCancelFilterActive();
    }
    screen._filterMutationDepth += 1;
}

/**
 * Finish a filter mutation and reload the queue if the Cancelled status filter
 * was entered or left.
 *
 * @param {PickingListScreen} screen the patched screen
 * @returns {Promise|undefined} the queue reload, when the filter status changed
 */
function endFilterMutation(screen) {
    screen._filterMutationDepth -= 1;
    if (screen._filterMutationDepth > 0) {
        return undefined;
    }
    const wasCancelFilterActive = screen._cancelFilterBeforeMutation;
    screen._cancelFilterBeforeMutation = undefined;
    if (screen.isCancelFilterActive() !== wasCancelFilterActive) {
        // Drop the previous queue right away so rows from the other status
        // never linger in `state.pickings` while the new request is in flight.
        screen.state.moveStatsByPickingId = {};
        screen.state.pickings = [];
        screen.state.collapsedGroups = {};
        screen.computeGroups();
        return screen.loadPickings();
    }
    return undefined;
}

/**
 * Run a filter mutation and reload the queue when it enters or leaves the
 * Cancelled status filter.
 *
 * @param {PickingListScreen} screen the patched screen
 * @param {Function} mutator the original filter mutator
 * @returns {*} the mutator result, or the reload promise
 */
function runFilterMutation(screen, mutator) {
    beginFilterMutation(screen);
    let result = null;
    try {
        result = mutator();
    } catch (error) {
        endFilterMutation(screen);
        throw error;
    }
    return endFilterMutation(screen) || result;
}

patch(PickingListScreen.prototype, {
    /**
     * Whether the operator is explicitly looking at cancelled operations.
     *
     * @returns {Boolean} whether the status filter selects Cancelled
     */
    isCancelFilterActive() {
        return (
            this.state.activeFilters.includes("state") &&
            this.state.filterValues.state === CANCELED_STATE
        );
    },

    getMatchingPickings(query = "") {
        const showCanceled = this.isCancelFilterActive();
        return super
            .getMatchingPickings(query)
            .filter((picking) => showCanceled || picking.state !== CANCELED_STATE);
    },

    /**
     * Load the queue matching the active status filter. Cancelled pickings are
     * only read when the Cancelled filter is active, so they never pollute
     * `state.pickings` nor the Open/visible counters. A request token keeps a
     * late response from an older filter from overwriting the current queue.
     */
    async loadPickings() {
        this.state.loading = true;
        const {type, warehouseId} = this.props.params || {};
        const loadCanceled = this.isCancelFilterActive();
        const domain = [
            ["picking_type_id.warehouse_id", "=", warehouseId],
            ["picking_type_id.code", "=", type],
            loadCanceled
                ? ["state", "=", CANCELED_STATE]
                : ["state", "not in", ["done", CANCELED_STATE]],
        ];
        const fields = ["name", "partner_id", "scheduled_date", "state"];
        const requestId = (this._pickingsRequestId =
            (this._pickingsRequestId || 0) + 1);
        const isCurrentRequest = () => this._pickingsRequestId === requestId;
        let result = [];
        try {
            result = await this.inventory.searchRead("stock.picking", domain, fields, {
                order: "scheduled_date asc",
            });
        } catch (error) {
            if (!isCurrentRequest()) {
                return;
            }
            if (!loadCanceled) {
                this.state.loading = false;
                throw error;
            }
            // The API wrapper already notified the operator. Keep an empty
            // list rendered instead of leaving the screen stuck on load.
            this.state.moveStatsByPickingId = {};
            this.state.pickings = [];
            this.state.collapsedGroups = {};
            this.computeGroups();
            this.state.loading = false;
            return;
        }
        if (!isCurrentRequest()) {
            return;
        }
        let moveStats = {};
        try {
            moveStats = await this.loadMoveStats(result);
        } catch (error) {
            if (!isCurrentRequest()) {
                return;
            }
            if (!loadCanceled) {
                this.state.loading = false;
                throw error;
            }
            // Keep the cancelled rows visible even if their move statistics
            // could not be read; the API wrapper already notified the operator.
            moveStats = {};
        }
        if (!isCurrentRequest()) {
            return;
        }
        this.state.moveStatsByPickingId = moveStats;
        this.state.pickings = result;
        this.state.collapsedGroups = {};
        this.computeGroups();
        this.state.loading = false;
    },

    addFilter(ev) {
        return runFilterMutation(this, () => super.addFilter(ev));
    },

    removeFilter(filter) {
        return runFilterMutation(this, () => super.removeFilter(filter));
    },

    setFilterValue(filter, value) {
        return runFilterMutation(this, () => super.setFilterValue(filter, value));
    },

    setStateFilter(value) {
        return runFilterMutation(this, () => super.setStateFilter(value));
    },

    clearFilters() {
        return runFilterMutation(this, () => super.clearFilters());
    },

    applyFilterConfig(config) {
        // During setup, loadDefaultFilter applies the restored filter before
        // the initial loadPickings call reads the matching queue.
        if (this.state.loading) {
            return super.applyFilterConfig(config);
        }
        return runFilterMutation(this, () => super.applyFilterConfig(config));
    },
});
