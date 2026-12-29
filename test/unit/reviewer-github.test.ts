import assert from "node:assert/strict";
import { describe,it } from "node:test";
import { planReviewerGithubArgs } from "../../src/runs/shared/reviewer-github.ts";
import { reviewerCommandEnv } from "../../src/runs/shared/reviewer-shell.ts";

describe("scoped reviewer GitHub",()=>{
	it("permits the actual reviewer queries and fixes GET and hostname",()=>{
		const sha="14f6e63e7cefa9133fd567b47325bb9723a93a32";
		const endpoint="repos/paperniuk/splash/git/trees/"+sha+"?recursive=1";
		assert.deepEqual(planReviewerGithubArgs("gh api '"+endpoint+"' --jq '.tree[] | select(.path | test(\"StepCosts\")) | .path'"),[
			"api","--hostname","github.com","--method","GET",endpoint,"--jq",'.tree[] | select(.path | test("StepCosts")) | .path',
		]);
		assert.deepEqual(planReviewerGithubArgs("gh api repos/paperniuk/splash/contents/runtime/metal/abi/MoE.h?ref="+sha+" -H Accept:application/vnd.github.raw+json"),[
			"api","--hostname","github.com","--method","GET","repos/paperniuk/splash/contents/runtime/metal/abi/MoE.h?ref="+sha,"--header","Accept:application/vnd.github.raw+json",
		]);
		for(const s of ["git/commits/"+sha,"git/ref/heads/m1","commits/"+sha,"git/trees/"+sha+"?recursive=1"])assert.ok(planReviewerGithubArgs("gh api repos/paperniuk/splash/"+s));
		assert.deepEqual(planReviewerGithubArgs("gh api -X GET repos/owner/repo/pulls?state=open&per_page=20"),["api","--hostname","github.com","--method","GET","repos/owner/repo/pulls?state=open&per_page=20"]);
		assert.deepEqual(planReviewerGithubArgs("gh pr view 17 --repo owner/repo --json title,headRefOid --jq .title"),["pr","view","17","--repo","github.com/owner/repo","--json","title,headRefOid","--jq",".title"]);
		assert.deepEqual(planReviewerGithubArgs("gh repo view owner/repo"),["repo","view","github.com/owner/repo"]);
		assert.ok(planReviewerGithubArgs("gh run view 123 --repo owner/repo --log-failed"));
	});
	it("rejects remote mutation, aliases, credentials, arbitrary hosts and shell injection",()=>{
		for(const command of [
			"gh auth token","gh auth status --show-token","gh config list","gh alias set foo bar","gh extension install foo/bar","gh repo clone owner/repo","gh repo delete owner/repo","gh pr merge 1 --repo owner/repo","gh pr checkout 1 --repo owner/repo","gh pr comment 1 --repo owner/repo","gh issue close 1 --repo owner/repo","gh run rerun 1 --repo owner/repo","gh workflow run ci.yml","gh api graphql --method GET","gh api user","gh api /user","gh api https://evil.example/repos/owner/repo","gh api repos/owner/repo/actions/secrets","gh api repos/owner/repo/actions/artifacts","gh api repos/owner/repo/../repo","gh api repos/owner/repo/contents/%2e%2e/secrets","gh api repos/owner/repo/pulls -X POST","gh api repos/owner/repo/pulls --method PATCH","gh api repos/owner/repo/issues --input /tmp/x","gh api repos/owner/repo/issues -F title=x","gh api repos/owner/repo/issues -f title=x","gh api repos/owner/repo --hostname evil.example","gh api repos/owner/repo --verbose","gh api repos/owner/repo --include","gh api repos/owner/repo -H 'Authorization: secret'","gh api repos/owner/repo -H 'X-HTTP-Method-Override: POST'","gh api repos/owner/repo?access_token=x","gh api repos/owner/repo --jq '$ENV'","gh api repos/owner/repo --jq 'env'","gh api repos/owner/repo --template '{{.}}'","gh api repos/owner/repo; gh auth token","gh api repos/owner/repo | cat","gh api repos/owner/repo > file","gh api repos/owner/repo --jq 'a","gh pr view 1","gh pr view 1 --repo evil.example/owner/repo","gh pr view 1 --repo owner/repo --web","gh pr checks 1 --repo owner/repo --watch","gh run list --repo owner/repo --limit 99999","gh repo view owner/repo extra",
		])assert.throws(()=>planReviewerGithubArgs(command),undefined,command);
	});
	it("disables debug and prompts without forwarding credentials",()=>{
		const env=reviewerCommandEnv();
		assert.equal(env.GH_HOST,"github.com");
		assert.equal(env.GH_PROMPT_DISABLED,"1");
		assert.equal(env.GH_TOKEN,undefined);assert.equal(env.GITHUB_TOKEN,undefined);assert.equal(env.GH_DEBUG,undefined);
	});
});
