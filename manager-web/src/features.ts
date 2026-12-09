// Temporarily paused. Re-enabling the UI also requires the backend policy change.
// This flag only enables local draft requests, never real invoice issuance.
export const EINVOICE_ENABLED = false;

export const EINVOICE_DRAFT_LABEL = EINVOICE_ENABLED
  ? "Chờ phát hành"
  : "Bản nháp (tạm dừng)";
