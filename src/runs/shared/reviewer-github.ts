/** Parse only literal argv; no shell, expansion, redirection, or pipelines.
 * Quotes allow an endpoint query or a jq expression to be passed as one arg.
 */
export function githubTokens(command:string): string[] {
	if(command.length>4096 || /[\r\n\t\0]/.test(command)) throw Error("Invalid scoped GitHub command.");
	const result:string[]=[];
	let token="", quote="", started=false;
	for(let i=0;i<command.length;i++){
		const c=command[i]!;
		if(quote){
			if(c===quote){quote="";continue;}
			if(quote==='"'&&c==="\\"&&['"',"\\","$"].includes(command[i+1]??"")){token+=command[++i];continue;}
			token+=c;continue;
		}
		if(c===" "){if(started){result.push(token);token="";started=false;}continue;}
		if(c==="'"||c==='"'){quote=c;started=true;continue;}
		if(!/[A-Za-z0-9_./:=+@,*?&%#-]/.test(c))throw Error("Scoped GitHub rejects shell syntax; quote jq expressions.");
		token+=c;started=true;
	}
	if(quote)throw Error("Unclosed argument quote.");
	if(started)result.push(token);
	return result;
}
const REPO=/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
function repository(s:string):boolean{return REPO.test(s)&&!s.split("/").some(x=>x==="."||x==="..");}
function cleanPart(s:string):boolean{return !!s&&/^[A-Za-z0-9._/-]+$/.test(s)&&!s.split("/").some(x=>!x||x==="."||x==="..");}
const QUERY=new Set(["ref","recursive","page","per_page","state","sha","path","since","until","sort","direction","head","base","status","event","branch","filter","check_name","conclusion","author","committer","created","updated","workflow_id"]);
function endpoint(value:string):string{
	const [pathname,query,...extra]=value.replace(/^\/(?=repos\/)/,"").split("?");
	if(!pathname||extra.length||!cleanPart(pathname))throw Error("GitHub API endpoint must be an explicit github.com repos/owner/repo path.");
	const parts=pathname.split("/");
	if(parts[0]!=="repos"||!repository(parts.slice(1,3).join("/")))throw Error("Only GitHub repository inspection endpoints are allowed.");
	const rest=parts.slice(3).join("/");
	// Explicit GET-only source, refs, history, issues, PRs, releases and CI metadata.
	// No authentication/configuration endpoints, GraphQL, secret/variable or artifact downloads.
	const allowed=!rest||/^(?:contents(?:\/.+)?|git\/(?:trees|commits|blobs|ref|refs)(?:\/.+)?|commits(?:\/[^/]+(?:\/(?:comments|check-runs|check-suites|status|statuses|pulls))?)?|branches(?:\/.+)?|tags|compare\/[^/]+|contributors|languages|issues(?:\/(?:[0-9]+(?:\/(?:comments|events|timeline|labels))?|comments\/[0-9]+))?|pulls(?:\/[0-9]+(?:\/(?:files|commits|comments|reviews|requested_reviewers))?)?|releases(?:\/(?:latest|[0-9]+|tags\/[^/]+))?|actions\/(?:runs(?:\/[0-9]+(?:\/jobs)?)?|workflows(?:\/[A-Za-z0-9_.-]+(?:\/runs)?)?|jobs\/[0-9]+)|check-runs\/[0-9]+|check-suites\/[0-9]+)$/.test(rest);
	if(!allowed)throw Error("GitHub API endpoint denied; only source, review and CI inspection are allowed.");
	if(query!==undefined){
		if(!query||!query.split("&").every(pair=>{
			const [k,v,...tail]=pair.split("=");
			return !!k&&QUERY.has(k)&&!!v&&!tail.length&&/^[A-Za-z0-9._/@:%+,-]+$/.test(v);
		}))throw Error("GitHub API query parameter denied.");
	}
	return pathname+(query===undefined?"":"?"+query);
}
function jq(s:string):string{
	// Do not expose process environment or module loading even if a future jq
	// implementation supports them. No shell is involved in jq evaluation.
	if(!s||s.length>2048||/[\x00-\x1f]|\$ENV\b|\benv\b|\b(?:include|import|modulemeta|input|inputs)\b/.test(s))throw Error("GitHub jq expression denied.");
	return s;
}
function media(s:string):string{
	if(!/^Accept: ?application\/vnd\.github(?:\.v3)?(?:\.(?:raw|diff|patch|html|text|full))?(?:\+json)?$/i.test(s))throw Error("Only an approved GitHub Accept media header is allowed.");
	return s;
}
function api(args:string[]):string[]{
	let target:string|undefined;
	const opts:string[]=[];
	let method=false;
	for(let i=0;i<args.length;i++){
		const v=args[i]!;
		if(v==="-X"||v==="--method"){
			if(method||args[++i]!=="GET")throw Error("GitHub API is GET-only.");method=true;continue;
		}
		if(v==="-H"||v==="--header"){opts.push("--header",media(args[++i]??""));continue;}
		if(v==="--jq"||v==="-q"){opts.push("--jq",jq(args[++i]??""));continue;}
		if(v==="--paginate"){opts.push(v);continue;}
		if(v.startsWith("-")||target)throw Error("GitHub API option denied; no fields, bodies, custom hosts, debug, or writes.");
		target=endpoint(v);
	}
	if(!target)throw Error("GitHub API requires a repository inspection endpoint.");
	return ["api","--hostname","github.com","--method","GET",target,...opts];
}
const COMMANDS:Record<string,{bool:string[],values:Record<string,string>,positionals:number}>={
	"repo view":{bool:[],values:{"--branch":"ref","-b":"ref"},positionals:1},
	"pr view":{bool:["--comments","-c"],values:{},positionals:1},
	"pr list":{bool:["--draft","-d"],values:{"--state":"state","-s":"state","--head":"ref","-H":"ref","--base":"ref","-B":"ref","--limit":"limit","-L":"limit","--author":"ref","-A":"ref","--label":"text","-l":"text","--search":"text","-S":"text"},positionals:0},
	"pr diff":{bool:["--name-only","--patch"],values:{},positionals:1},
	"pr checks":{bool:["--required"],values:{},positionals:1},
	"issue view":{bool:["--comments","-c"],values:{},positionals:1},
	"issue list":{bool:[],values:{"--state":"state","-s":"state","--limit":"limit","-L":"limit","--label":"text","-l":"text","--search":"text","-S":"text"},positionals:0},
	"run view":{bool:["--exit-status","--log","--log-failed"],values:{"--job":"id","-j":"id","--attempt":"id","-a":"id"},positionals:1},
	"run list":{bool:[],values:{"--branch":"ref","-b":"ref","--commit":"ref","-c":"ref","--limit":"limit","-L":"limit","--status":"ref","-s":"ref","--workflow":"text","-w":"text"},positionals:0},
};
function readCommand(args:string[]):string[]{
	const [group,verb,...rest]=args;
	const key=group+" "+verb,spec=COMMANDS[key];
	if(!spec)throw Error("Only read-only GitHub API, repo view, PR/issue inspect and workflow run inspection are allowed.");
	const out=[group!,verb!];let selectedRepo=false,positionals=0;
	for(let i=0;i<rest.length;i++){
		const v=rest[i]!;
		if(v==="--repo"||v==="-R"){
			const r=rest[++i]??"";
			if(group==="repo"||selectedRepo||!repository(r))throw Error("Specify a GitHub owner/repo only.");
			out.push("--repo","github.com/"+r);selectedRepo=true;continue;
		}
		if(v==="--json"){const f=rest[++i]??"";if(!/^[A-Za-z][A-Za-z0-9]*(?:,[A-Za-z][A-Za-z0-9]*)*$/.test(f))throw Error("Invalid JSON field list.");out.push(v,f);continue;}
		if(v==="--jq"||v==="-q"){out.push("--jq",jq(rest[++i]??""));continue;}
		if(spec.bool.includes(v)){out.push(v);continue;}
		const kind=spec.values[v];
		if(kind){
			const x=rest[++i]??"";
			const valid=kind==="limit"?/^(?:[1-9]|[1-9][0-9]|100)$/.test(x):kind==="id"?/^[1-9][0-9]{0,19}$/.test(x):kind==="state"?/^(open|closed|merged|all)$/.test(x):kind==="ref"?cleanPart(x):x.length>0&&x.length<=512&&!x.startsWith("-")&&!/[\x00-\x1f]/.test(x);
			if(!valid)throw Error("GitHub option value denied: "+v);
			out.push(v,x);continue;
		}
		if(v.startsWith("-")||++positionals>spec.positionals)throw Error("GitHub inspection command option denied.");
		if(group==="repo"){if(!repository(v))throw Error("Specify a GitHub owner/repo only.");out.push("github.com/"+v);selectedRepo=true;}
		else {if(!/^[1-9][0-9]{0,19}$/.test(v))throw Error("Use a numeric issue, PR, or run ID.");out.push(v);}
	}
	if(!selectedRepo)throw Error("Explicit GitHub owner/repo required (use --repo owner/repo).");
	if(spec.positionals&&positionals!==spec.positionals)throw Error("Explicit repository or numeric ID required.");
	return out;
}
export function planReviewerGithubArgs(command:string):string[]{
	const [head,...args]=githubTokens(command);
	if(head!=="gh")throw Error("Expected gh.");
	return args[0]==="api"?api(args.slice(1)):readCommand(args);
}
