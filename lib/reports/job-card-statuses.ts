/** The statuses a Job Card can have now (chk_work_orders_status), in working order. */
export const ACTIVE_JOB_CARD_STATUSES = [
  "Created", "Under Review", "Approved", "Waiting Materials", "Partially Issued", "Materials Issued", "Assigned", "In Progress", "Closure Requested", "Closed",
] as const;
