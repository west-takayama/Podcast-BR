import { postIssues } from "../lib/postLimits";

/** 投稿先の上限に収まらない所。問題が無ければ何も出さない。 */
export default function PostIssues({ title, body }: { title: string; body: string }) {
  const issues = postIssues({ title, body });
  if (!issues.length) return null;
  return <p className="muted post-issues" role="note">
    {issues.some(issue => issue.blocked) ? "⚠️ このままでは投稿できない所があります。" : "投稿前に確かめてください。"}
    {issues.map(issue => `${issue.media}: ${issue.text}`).join("、")}
  </p>;
}
