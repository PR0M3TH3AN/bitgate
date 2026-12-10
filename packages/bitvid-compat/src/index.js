// BitVid compatibility: its reference policy, and its moderation verdict
// mapped onto the canonical decision and back.
export * from "./profile.js";
export {
  BITVID_HIDE_REASONS,
  BITVID_UNMAPPED_FIELDS,
  fromBitvidModeration,
  toBitvidModeration,
} from "./moderation.js";
