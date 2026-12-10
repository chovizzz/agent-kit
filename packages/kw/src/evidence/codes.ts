/** 出处校验拒收码:封闭枚举(§5.2),测试逐个覆盖。 */
export const VERIFIER_REJECT_CODES = [
  'unknown_chunk',
  'bad_field',
  'quote_length',
  'quote_not_found',
  'quote_ambiguous',
  'unknown_entity_type',
  'unknown_attribute',
  'bad_entity_key',
  'reserved_key_prefix',
  'statement_type_not_allowed',
  'bad_effective_date',
  'value_invalid',
  'statement_invalid',
  'field_too_long',
  'derived_text_sensitive',
] as const;
export type VerifierRejectCode = (typeof VERIFIER_REJECT_CODES)[number];

/** 只丢弃取代边的原因计数码。 */
export const SUPERSEDE_NOTE = 'supersede_edge_rejected';
