// Local stand-in for api.github.com, so the raw OpenAPI->MCP wrapper can be
// exercised end to end with no DNS. Serves the three endpoints in
// dump/specs/github-mini.yaml.
//
// The payloads are SHAPE FIXTURES, not measurements: they mimic the field set
// and nesting of the real GitHub REST API (the ~80-key PR object, every
// *_url, _links.*, head.repo, base.repo) so the wrapper's output can be
// compared against the curated server's. Numbers are illustrative.
//
//   node --experimental-strip-types dump/scripts/mock-github-rest.ts [--port=8787]
import { createServer } from "node:http";

const PORT = Number(process.env.PORT ?? process.argv.find((a) => a.startsWith("--port="))?.slice(7) ?? 8787);
const BASE = `http://127.0.0.1:${PORT}`;
const API = "https://api.github.com";

const user = (login: string, id: number) => ({
  login,
  id,
  node_id: `MDQ6VXNlcj${id}`,
  avatar_url: `https://avatars.githubusercontent.com/u/${id}?v=4`,
  gravatar_id: "",
  url: `${API}/users/${login}`,
  html_url: `https://github.com/${login}`,
  followers_url: `${API}/users/${login}/followers`,
  following_url: `${API}/users/${login}/following{/other_user}`,
  gists_url: `${API}/users/${login}/gists{/gist_id}`,
  starred_url: `${API}/users/${login}/starred{/owner}{/repo}`,
  subscriptions_url: `${API}/users/${login}/subscriptions`,
  organizations_url: `${API}/users/${login}/orgs`,
  repos_url: `${API}/users/${login}/repos`,
  events_url: `${API}/users/${login}/events{/privacy}`,
  received_events_url: `${API}/users/${login}/received_events`,
  type: "User",
  user_view_type: "public",
  site_admin: false,
});

const repo = (owner: string, name: string) => ({
  id: 70107786,
  node_id: "MDEwOlJlcG9zaXRvcnk3MDEwNzc4Ng==",
  name,
  full_name: `${owner}/${name}`,
  private: false,
  owner: user(owner, 14985020),
  html_url: `https://github.com/${owner}/${name}`,
  description: "The React Framework",
  fork: false,
  url: `${API}/repos/${owner}/${name}`,
  forks_url: `${API}/repos/${owner}/${name}/forks`,
  keys_url: `${API}/repos/${owner}/${name}/keys{/key_id}`,
  collaborators_url: `${API}/repos/${owner}/${name}/collaborators{/collaborator}`,
  teams_url: `${API}/repos/${owner}/${name}/teams`,
  hooks_url: `${API}/repos/${owner}/${name}/hooks`,
  issue_events_url: `${API}/repos/${owner}/${name}/issues/events{/number}`,
  events_url: `${API}/repos/${owner}/${name}/events`,
  assignees_url: `${API}/repos/${owner}/${name}/assignees{/user}`,
  branches_url: `${API}/repos/${owner}/${name}/branches{/branch}`,
  tags_url: `${API}/repos/${owner}/${name}/tags`,
  blobs_url: `${API}/repos/${owner}/${name}/git/blobs{/sha}`,
  git_tags_url: `${API}/repos/${owner}/${name}/git/tags{/sha}`,
  git_refs_url: `${API}/repos/${owner}/${name}/git/refs{/sha}`,
  trees_url: `${API}/repos/${owner}/${name}/git/trees{/sha}`,
  statuses_url: `${API}/repos/${owner}/${name}/statuses/{sha}`,
  languages_url: `${API}/repos/${owner}/${name}/languages`,
  stargazers_url: `${API}/repos/${owner}/${name}/stargazers`,
  contributors_url: `${API}/repos/${owner}/${name}/contributors`,
  subscribers_url: `${API}/repos/${owner}/${name}/subscribers`,
  subscription_url: `${API}/repos/${owner}/${name}/subscription`,
  commits_url: `${API}/repos/${owner}/${name}/commits{/sha}`,
  git_commits_url: `${API}/repos/${owner}/${name}/git/commits{/sha}`,
  comments_url: `${API}/repos/${owner}/${name}/comments{/number}`,
  issue_comment_url: `${API}/repos/${owner}/${name}/issues/comments{/number}`,
  contents_url: `${API}/repos/${owner}/${name}/contents/{+path}`,
  compare_url: `${API}/repos/${owner}/${name}/compare/{base}...{head}`,
  merges_url: `${API}/repos/${owner}/${name}/merges`,
  archive_url: `${API}/repos/${owner}/${name}/{archive_format}{/ref}`,
  downloads_url: `${API}/repos/${owner}/${name}/downloads`,
  issues_url: `${API}/repos/${owner}/${name}/issues{/number}`,
  pulls_url: `${API}/repos/${owner}/${name}/pulls{/number}`,
  milestones_url: `${API}/repos/${owner}/${name}/milestones{/number}`,
  notifications_url: `${API}/repos/${owner}/${name}/notifications{?since,all,participating}`,
  labels_url: `${API}/repos/${owner}/${name}/labels{/name}`,
  releases_url: `${API}/repos/${owner}/${name}/releases{/id}`,
  deployments_url: `${API}/repos/${owner}/${name}/deployments`,
  created_at: "2016-10-05T23:32:51Z",
  updated_at: "2026-12-21T00:12:44Z",
  pushed_at: "2026-12-21T00:09:03Z",
  git_url: `git://github.com/${owner}/${name}.git`,
  ssh_url: `git@github.com:${owner}/${name}.git`,
  clone_url: `https://github.com/${owner}/${name}.git`,
  svn_url: `https://github.com/${owner}/${name}`,
  homepage: "https://nextjs.org",
  size: 1234567,
  stargazers_count: 135402,
  watchers_count: 135402,
  language: "JavaScript",
  has_issues: true,
  has_projects: true,
  has_downloads: true,
  has_wiki: false,
  has_pages: false,
  has_discussions: true,
  forks_count: 29011,
  mirror_url: null,
  archived: false,
  disabled: false,
  open_issues_count: 2814,
  license: {
    key: "mit",
    name: "MIT License",
    spdx_id: "MIT",
    url: `${API}/licenses/mit`,
    node_id: "MDc6TGljZW5zZTEz",
  },
  allow_forking: true,
  is_template: false,
  web_commit_signoff_required: false,
  topics: ["react", "nextjs", "framework"],
  visibility: "public",
  forks: 29011,
  open_issues: 2814,
  watchers: 135402,
  default_branch: "canary",
  score: 1.0,
});

const branch = (owner: string, name: string, label: string, ref: string, sha: string) => ({
  label,
  ref,
  sha,
  user: user(owner, 14985020),
  repo: repo(owner, name),
});

const links = (owner: string, name: string, n: number) => ({
  self: { href: `${API}/repos/${owner}/${name}/pulls/${n}` },
  html: { href: `https://github.com/${owner}/${name}/pull/${n}` },
  issue: { href: `${API}/repos/${owner}/${name}/issues/${n}` },
  comments: { href: `${API}/repos/${owner}/${name}/issues/${n}/comments` },
  review_comments: { href: `${API}/repos/${owner}/${name}/pulls/${n}/comments` },
  review_comment: { href: `${API}/repos/${owner}/${name}/pulls/comments{/number}` },
  commits: { href: `${API}/repos/${owner}/${name}/pulls/${n}/commits` },
  statuses: { href: `${API}/repos/${owner}/${name}/statuses/${"0".repeat(40)}` },
});

type Seed = { number: number; title: string; login: string; uid: number; body: string; files: string[] };

const SEEDS: Seed[] = [
  {
    number: 103662,
    title: "Turbopack: generate CSS Modules as mergeable ES modules",
    login: "lukesandberg",
    uid: 498101,
    body: "### What?\n\nIn Turbopack, the JavaScript side of a CSS Module (`.module.css`) is now a regular, generated ES module. Scope hoisting can merge it into its importers.\n\n### Why?\n\nThe JavaScript of a CSS Module used to be hand-written code. It was neither analyzable nor mergeable.\n\n### How?\n\nEach CSS Module gets a generated JavaScript facade module.",
    files: [
      "crates/next-core/src/next_client_reference/ecmascript_client_reference/ecmascript_client_reference_module.rs",
      "test/production/css-features/css-modules-packages.test.ts",
      "test/production/css-modules/css-modules-packages.test.ts",
    ],
  },
  {
    number: 103660,
    title: "Turbopack: call this-free CommonJS exports without the (0, …) wrapper",
    login: "lukesandberg",
    uid: 498101,
    body: "### What?\n\nWhen a CommonJS export does not use `this`, Turbopack now calls it directly instead of emitting a `(0, fn)()` wrapper.\n\n### Why?\n\nThe wrapper defeats scope hoisting and adds a call frame to every invocation.",
    files: [
      "turbopack/crates/turbopack-ecmascript/src/analyzer/mod.rs",
      "turbopack/crates/turbopack-ecmascript/src/chunk/module.rs",
    ],
  },
  {
    number: 103659,
    title: "docs: add HTTP security headers and metadataBase to production checklist",
    login: "cygaco",
    uid: 9021034,
    body: "Adds two missing items to the production checklist: `metadataBase` for absolute OG image URLs, and a minimal set of HTTP security headers.\n\nCloses #103512.",
    files: ["docs/01-app/02-guides/production-checklist.mdx"],
  },
];

const sha = (n: number, i: number) => `${n}${i}`.padEnd(40, "0").slice(0, 40);

function pullRequest(seed: Seed, owner: string, name: string) {
  const n = seed.number;
  const headSha = sha(n, 1);
  return {
    url: `${API}/repos/${owner}/${name}/pulls/${n}`,
    id: 2100000000 + n,
    node_id: `PR_kwDOBDC0G85${n}`,
    html_url: `https://github.com/${owner}/${name}/pull/${n}`,
    diff_url: `https://github.com/${owner}/${name}/pull/${n}.diff`,
    patch_url: `https://github.com/${owner}/${name}/pull/${n}.patch`,
    issue_url: `${API}/repos/${owner}/${name}/issues/${n}`,
    commits_url: `${API}/repos/${owner}/${name}/pulls/${n}/commits`,
    review_comments_url: `${API}/repos/${owner}/${name}/pulls/${n}/comments`,
    review_comment_url: `${API}/repos/${owner}/${name}/pulls/comments{/number}`,
    comments_url: `${API}/repos/${owner}/${name}/issues/${n}/comments`,
    statuses_url: `${API}/repos/${owner}/${name}/statuses/${headSha}`,
    number: n,
    state: "open",
    locked: false,
    title: seed.title,
    user: user(seed.login, seed.uid),
    body: seed.body,
    labels: [
      {
        id: 2918654798,
        node_id: "LA_kwDOBDC0G87N8VKO",
        url: `${API}/repos/${owner}/${name}/labels/Turbopack`,
        name: "Turbopack",
        color: "8B5CF6",
        default: false,
        description: "Turbopack related issues and PRs",
      },
    ],
    milestone: null,
    active_lock_reason: null,
    created_at: "2026-12-20T18:04:11Z",
    updated_at: "2026-12-21T00:09:03Z",
    closed_at: null,
    merged_at: null,
    merge_commit_sha: null,
    assignee: null,
    assignees: [],
    requested_reviewers: [user("ijjk", 1039874)],
    requested_teams: [],
    head: branch(seed.login, name, `${seed.login}:turbopack-css-modules-esm`, `turbopack-css-modules-esm`, headSha),
    base: branch("vercel", name, "vercel:canary", "canary", sha(n, 2)),
    _links: links(owner, name, n),
    author_association: "CONTRIBUTOR",
    auto_merge: null,
    draft: false,
    merged: false,
    mergeable: true,
    rebaseable: true,
    mergeable_state: "blocked",
    merged_by: null,
    comments: 2,
    review_comments: 5,
    maintainer_can_modify: true,
    commits: 3,
    additions: 214,
    deletions: 87,
    changed_files: seed.files.length,
  };
}

function diffEntry(seed: Seed, filename: string, index: number) {
  const n = seed.number;
  return {
    sha: sha(n, index + 3),
    filename,
    status: "modified",
    additions: 2 + index,
    deletions: 1,
    changes: 3 + index,
    blob_url: `https://github.com/vercel/next.js/blob/${sha(n, 1)}/${filename}`,
    raw_url: `https://github.com/vercel/next.js/raw/${sha(n, 1)}/${filename}`,
    contents_url: `${API}/repos/vercel/next.js/contents/${filename}?ref=${sha(n, 1)}`,
    patch: `@@ -1,7 +1,8 @@\n import { x } from "y";\n-const a = 1;\n+const a = 2;\n+const b = 3;\n export { a };`,
  };
}

const json = (res: import("node:http").ServerResponse, body: unknown) => {
  const text = JSON.stringify(body);
  res.writeHead(200, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(text) });
  res.end(text);
};

const server = createServer((req, res) => {
  const url = new URL(req.url ?? "/", BASE);
  const m = url.pathname.match(/^\/repos\/([^/]+)\/([^/]+)\/pulls(?:\/(\d+)(\/files)?)?$/);
  if (!m) {
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ message: "Not Found" }));
    return;
  }
  const [, owner, name, rawNumber, files] = m;
  const perPage = Math.min(Number(url.searchParams.get("per_page") ?? 30), 100);

  if (!rawNumber) {
    const state = url.searchParams.get("state") ?? "open";
    const list = SEEDS.filter((s) => state === "all" || state === "open").slice(0, perPage);
    json(res, list.map((s) => pullRequest(s, owner, name)));
    return;
  }

  const seed = SEEDS.find((s) => s.number === Number(rawNumber));
  if (!seed) {
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ message: "Not Found", documentation_url: "https://docs.github.com/rest" }));
    return;
  }
  if (files) {
    json(res, seed.files.slice(0, perPage).map((f, i) => diffEntry(seed, f, i)));
    return;
  }
  json(res, pullRequest(seed, owner, name));
});

server.listen(PORT, "127.0.0.1", () => {
  process.stderr.write(`mock github rest on ${BASE} (fixtures: ${SEEDS.length} PRs)\n`);
});
