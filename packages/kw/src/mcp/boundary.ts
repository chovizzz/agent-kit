/** stdio 不是多租户边界的声明(CONTRACT §17.7)。initialize.instructions、`kw status` 与文档同源。 */
export const STDIO_BOUNDARY_NOTE =
  'The local stdio MCP server is not a multi-tenant boundary: it trusts the OS user that started it, serves every published release of this one project store, and does not authenticate callers. Readers write short-lived lease files under the store root.';
