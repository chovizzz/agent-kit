/** 严格解析器的「文件级拒收」:携带稳定 reason(进 manifest.rejected[].reason),不是 KwError。 */
export class ParseReject extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = 'ParseReject';
  }
}
