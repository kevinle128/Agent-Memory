#!/usr/bin/env bash
# Writes one Vitest JSON report to the summary of the run.
# Fails when the report is missing or broken, or holds no passed test: an empty report is never a pass.
# Failed tests do not change the exit code here, because the test step already fails the job.
# Usage: test-summary.sh <report.json> <title>
set -u

report=$1
title=$2
summary=${GITHUB_STEP_SUMMARY:-/dev/stdout}
root=${GITHUB_WORKSPACE:-$PWD}

# Test names go into indented code blocks, one name per line, so that no name can end the block.
if ! text=$(jq -er --arg root "$root/" '
  def oneline: gsub("[\r\n]+"; " ");
  def path: .name | ltrimstr($root) | oneline;
  def ran: .status == "passed" or .status == "failed";
  def block: if length == 0 then "    (none)" else map("    " + .) | join("\n") end;
  [.testResults[].assertionResults[]] as $all
  | ([$all[] | select(.status == "passed")] | length) as $passed
  | select($passed > 0)
  | [.testResults[] | path as $file | .assertionResults[] | select(ran | not)
      | "\($file) > \(.fullName | oneline) [\(.status)]"] as $notRun
  | [.testResults[] | select(any(.assertionResults[]; ran) | not) | path] as $emptyFiles
  | "Passed: \($passed), failed: \([$all[] | select(.status == "failed")] | length), did not run: \($notRun | length)",
    "",
    "Tests that did not run:",
    "",
    ($notRun | block),
    "",
    "Files that ran no test:",
    "",
    ($emptyFiles | block)
' "$report" 2>/dev/null); then
  printf '## %s\n\nno report: the suite did not finish\n' "$title" >> "$summary"
  exit 1
fi

printf '## %s\n\n%s\n' "$title" "$text" >> "$summary"
