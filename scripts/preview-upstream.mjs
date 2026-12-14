import { execFileSync, spawnSync } from 'node:child_process';

const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
if (git('branch', '--show-current') !== 'custom' || git('status', '--porcelain')) {
  console.error('请先切换到 custom 分支并整理未提交的改动。');
  process.exit(2);
}
git('fetch', '--no-tags', 'upstream', 'refs/heads/main:refs/remotes/upstream/main');
const head = git('rev-parse', 'HEAD');
const upstream = git('rev-parse', 'upstream/main');
const commits = git('log', '--oneline', head + '..' + upstream);
if (!commits) {
  console.log('已包含 upstream/main 的全部提交。');
  process.exit(0);
}
console.log(commits);
const result = spawnSync('git', ['merge-tree', '--write-tree', '--name-only', head, upstream],
  { encoding: 'utf8' });
if (result.status === 0) {
  console.log('预演未发现 Git 冲突，请审核差异并测试。未执行合并。');
} else {
  console.error(result.status === 1 ? '预演发现合并冲突。' : '预演失败，请检查 Git 版本和仓库状态。');
  console.error(result.stdout || result.stderr || result.error?.message);
  process.exitCode = result.status || 2;
}
