/**
 * D3-nf(W0-50 占位):合成语料的**手写原子**(测试夹具,无个人数据、无主机 / 路径 / 链接)。形状同候选原子正文 `do\nwhy\nverify`(三行,无标签)。
 * 五个聚类(topic)各五条,中英混合;与仓内 rules / skills 正文一起构成「合成 + 仓内语料」。**只增不改**:改动任何一条都会改变冻结证据的输入摘要。
 */
export interface SyntheticAtom {
  readonly cluster: string;
  readonly text: string;
}

const A = (cluster: string, d: string, w: string, v: string): SyntheticAtom => ({
  cluster,
  text: `${d}\n${w}\n${v}`,
});

export const SYNTHETIC_ATOMS: readonly SyntheticAtom[] = Object.freeze([
  // vcs
  A(
    'synthetic:vcs',
    '每次提交只包含一个逻辑变更,提交说明用一句话写清楚改了什么、为什么改。',
    '混在一起的提交无法单独回退,评审者也很难判断每处改动的意图。',
    '抽查最近的提交,每个提交的文件清单都能被说明里的那一句话完整解释。',
  ),
  A(
    'synthetic:vcs',
    'Rebase the feature branch onto the latest main before opening a pull request and resolve every conflict locally.',
    'Reviewers should never have to untangle merge noise that the author could have removed beforehand.',
    'The pull request diff shows only the intended change and the branch has no merge commits from main.',
  ),
  A(
    'synthetic:vcs',
    '推送之前先查看将要推送的提交列表,确认没有夹带无关的临时文件和调试代码。',
    '已经推送的内容会被别人拉取,事后撤回既麻烦又容易遗留副作用。',
    '推送前运行一次提交列表的查看命令,列表里每一项都与当前任务有关。',
  ),
  A(
    'synthetic:vcs',
    'Tag every release from a clean checkout and record the exact commit identifier in the release notes.',
    'A release that cannot be traced back to one commit cannot be reproduced or audited later.',
    'Checking out the tag yields the same file tree that the published artifacts were built from.',
  ),
  A(
    'synthetic:vcs',
    '大文件和生成产物不要提交进版本库,把它们放进构建缓存或者制品仓库。',
    '二进制内容会让仓库体积持续膨胀,克隆和检出的时间也会越来越长。',
    '检查仓库的最大文件列表,没有超出约定大小的二进制文件或构建输出目录。',
  ),
  // testing
  A(
    'synthetic:testing',
    'Write a failing test that reproduces the bug first, then change the code until that test passes.',
    'A fix without a reproducing test cannot prove it addressed the reported behavior and may regress silently.',
    'Reverting only the source change makes the new test fail, and restoring it makes the test pass.',
  ),
  A(
    'synthetic:testing',
    '测试里不要依赖当前时间、随机数和网络,需要的话注入可控的替身。',
    '依赖外部状态的测试会偶发失败,团队很快就会习惯性地忽略红灯。',
    '连续运行同一组测试二十次,结果完全一致,并且断网环境下也能全部通过。',
  ),
  A(
    'synthetic:testing',
    'Assert on observable behavior at the public boundary instead of private helper functions.',
    'Tests coupled to internal structure break during harmless refactors and discourage cleanup work.',
    'Renaming an internal helper does not change the outcome of any test in the suite.',
  ),
  A(
    'synthetic:testing',
    '每个新增的分支条件都要有一个走到另一侧的用例,覆盖率数字不能代替断言。',
    '只执行过的代码不等于被验证过的代码,缺少断言的覆盖会制造虚假的安全感。',
    '临时把某个条件取反,至少有一个测试会因此失败。',
  ),
  A(
    'synthetic:testing',
    'Keep test data minimal and explicit so a reader can see why each value matters for the case.',
    'Large opaque fixtures hide the real cause of a failure and make updates risky.',
    'Each test file can be read top to bottom without opening any shared fixture to understand it.',
  ),
  // docs
  A(
    'synthetic:docs',
    '文档里的每条命令都要附上预期输出的关键片段,读者才能判断自己有没有做对。',
    '只有命令没有结果的说明会让人在出错时无法区分是环境问题还是操作问题。',
    '按文档从头执行一遍,每一步的输出都能与文档里写的片段对上。',
  ),
  A(
    'synthetic:docs',
    'Update the changelog in the same change that alters user visible behavior.',
    'Release notes written afterwards from memory miss details and attribute changes to the wrong version.',
    'Every user visible change in the diff has a matching entry under the unreleased heading.',
  ),
  A(
    'synthetic:docs',
    '给每个配置项写清楚默认值、合法范围和改动后的影响,不要只写它的名字。',
    '含糊的配置说明会让使用者靠猜测调参,出了问题也难以回溯原因。',
    '随机挑三个配置项,只看文档就能说出它们的默认值与合法取值范围。',
  ),
  A(
    'synthetic:docs',
    'Prefer one authoritative document per topic and link to it instead of copying paragraphs elsewhere.',
    'Duplicated explanations drift apart over time and leave readers unsure which copy is current.',
    'Searching for a distinctive sentence from the topic finds it in exactly one place.',
  ),
  A(
    'synthetic:docs',
    '故障排查文档按现象组织而不是按组件组织,每条现象给出判断步骤和处置办法。',
    '值班的人看到的是症状,不一定知道问题出在哪个组件里。',
    '拿最近一次事故的症状描述在文档里检索,能直接找到对应的排查条目。',
  ),
  // deploy
  A(
    'synthetic:deploy',
    '上线之前先在与生产结构一致的预发环境完整演练一次,包括回滚步骤。',
    '没有演练过的回滚在真正出事时往往走不通,耽误的时间会放大影响范围。',
    '演练记录里能看到发布与回滚各执行了一次,并且两次之后的服务状态检查都通过。',
  ),
  A(
    'synthetic:deploy',
    'Ship risky changes behind a flag that can be turned off without a new deployment.',
    'A flag turns an emergency redeploy into a configuration switch that takes seconds to apply.',
    'Disabling the flag in the staging environment restores the previous behavior immediately.',
  ),
  A(
    'synthetic:deploy',
    '数据库结构变更拆成多步发布:先加新字段,再切换读写,最后才删除旧字段。',
    '一步完成的结构变更会让新旧版本同时运行的窗口里出现读写错误。',
    '每一步发布后,上一版本的服务实例仍然可以正常读写数据。',
  ),
  A(
    'synthetic:deploy',
    'Record the configuration that was active during every deployment alongside the artifact version.',
    'Without that record an incident review cannot tell whether code or configuration caused the change.',
    'For any past deployment the stored record shows both the artifact version and the active settings.',
  ),
  A(
    'synthetic:deploy',
    '发布窗口避开业务高峰,并提前通知依赖方,出现异常时有人值守可以立即处理。',
    '高峰期的故障影响面更大,没有人值守的发布出问题后响应会明显变慢。',
    '发布公告里写明了窗口时间、负责人和联系方式,窗口内值守人员在线。',
  ),
  // review
  A(
    'synthetic:review',
    '评审意见要区分必须修改和可选建议,并且说明各自的理由。',
    '所有意见都写成同等重要会让作者无法判断先改什么,也容易引发不必要的争论。',
    '随机挑五条评审意见,每条都能看出它属于必须修改还是可选建议。',
  ),
  A(
    'synthetic:review',
    'Keep pull requests small enough that a reviewer can understand the whole change in one sitting.',
    'Very large changes receive shallow reviews and hide defects among unrelated edits.',
    'The diff of every merged request stays within the agreed size and touches one area of the system.',
  ),
  A(
    'synthetic:review',
    '作者先自己通读一遍变更再请求评审,把明显的遗留调试代码和拼写问题清理掉。',
    '评审者的注意力应该花在设计和正确性上,而不是替作者做最后的清理。',
    '提交评审时变更里没有调试输出、被注释掉的代码和未解释的待办标记。',
  ),
  A(
    'synthetic:review',
    'Explain the reasoning behind a non obvious decision in a code comment or the pull request description.',
    'Future maintainers can only see what the code does, not which alternatives were rejected and why.',
    'Asking a new teammate why the code works this way is answered by the comment or the description.',
  ),
  A(
    'synthetic:review',
    '合并前确认评审意见都已回复:采纳的改掉,不采纳的写明原因再关闭。',
    '悬而未决的意见会让后来的人搞不清当时到底有没有处理过。',
    '合并时评审页面里没有未解决的讨论串,每个讨论串都有最终结论。',
  ),
]);
