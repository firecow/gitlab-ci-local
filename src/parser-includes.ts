import {Argv} from "./argv.js";
import {Shell, safeBashString} from "./shell.js";
import {expandText} from "./expand.js";
import {getRulesResult} from "./rules.js";
import {prettyHrtime} from "./pretty-hrtime.js";
import fs from "fs-extra";
import {WriteStreams} from "./write-streams.js";
import {GitData} from "./git-data.js";
import assert, {AssertionError} from "node:assert";
import chalk from "chalk-template";
import {Parser} from "./parser.js";
import path from "node:path";
import semver from "semver";
import {RE2JS} from "re2js";
import {globbySync} from "globby";
import {Mutex} from "./mutex.js";

export type ParserIncludesInitOptions = {
    argv: Argv;
    cwd: string;
    stateDir: string;
    writeStreams: WriteStreams;
    gitData: GitData;
    fetchIncludes: boolean;
    variables: {[key: string]: string};
    expandVariables: boolean;
    maximumIncludes: number;
    inputs: {[key: string]: any};
};

type ParsedComponent = {
    _cache: {
        version: string | null | undefined;
        effectiveRef: string | undefined;
        sha: string | undefined;
    };
    gitData: GitData;
    domain: string;
    port: string;
    projectPath: string;
    componentPath: string;
    name: string;
    reference: string;
    version: string | null;
    effectiveRef: string;
    sha: string;
    isLocal: boolean;
};

type GitRemoteInfoContext = {
    gitData: GitData;
    domain: string;
    port: string;
    projectPath: string;
};

export class ParserIncludes {
    private static count: number = 0;
    private static gitRemoteInfoCache: Record<string, string> = {};

    static resetCount (): void {
        this.count = 0;
        this.gitRemoteInfoCache = {};
    }

    private static normalizeTriggerInclude (gitlabData: any, opts: ParserIncludesInitOptions) {
        const {writeStreams} = opts;
        for (const [jobName, jobData] of Object.entries<any>(gitlabData ?? {})) {
            if (typeof jobData.trigger?.include === "string") {
                jobData.trigger.include = [{
                    local: jobData.trigger.include,
                } ];
            } else if (jobData.trigger?.project) {
                writeStreams.memoStdout(chalk`{bgYellowBright  WARN } The job: \`{blueBright ${jobName}}\` will be no-op. Multi-project pipeline is not supported by gitlab-ci-local\n`);
            }
        }
    }

    static async init (gitlabData: any, opts: ParserIncludesInitOptions): Promise<any[]> {
        const {argv, inputs: inputsConfig} = opts;
        const fileInputs = inputsConfig._file ?? {};
        const cliGlobalInputs = inputsConfig._cliGlobal ?? {};
        const cliComponentInputs = inputsConfig._cliComponents ?? {};

        const isStructured = isStructuredInputsFile(fileInputs);
        const globalInputs = {...getGlobalFileInputs(fileInputs), ...cliGlobalInputs};
        this.count++;
        assert.ok(
            this.count <= opts.maximumIncludes + 1, // 1st init call is not counted
            chalk`This GitLab CI configuration is invalid: Maximum of {blueBright ${opts.maximumIncludes}} nested includes are allowed!. This limit can be increased with the --maximum-includes cli flags.`,
        );
        let includeDatas: any[] = [];
        const promises = [];
        const {stateDir, cwd, fetchIncludes, gitData, expandVariables, writeStreams} = opts;
        // cache the parsed component, because parseIncludeComponent is expensive and we would call it twice otherwise
        const componentParseCache = new Map<number, ParsedComponent>();

        const include = this.expandInclude(gitlabData?.include, opts.variables);

        this.normalizeTriggerInclude(gitlabData, opts);
        // Find files to fetch from remote and place in .gitlab-ci-local/includes
        for (const [index, value] of include.entries()) {
            if (value["rules"]) {
                const include_rules = value["rules"];
                const rulesResult = getRulesResult({argv, cwd, rules: include_rules, variables: opts.variables}, gitData);
                if (rulesResult.when === "never") {
                    continue;
                }
            }
            if (value["file"]) {
                for (const fileValue of Array.isArray(value["file"]) ? value["file"] : [value["file"]]) {
                    promises.push(this.downloadIncludeProjectFile(opts, value["project"], value["ref"] ?? "HEAD", fileValue));
                }
            } else if (value["template"]) {
                const {project, ref, file, domain} = this.covertTemplateToProjectFile(value["template"]);
                const url = `https://${domain}/${project}/-/raw/${ref}/${file}`;
                promises.push(this.downloadIncludeRemote(cwd, stateDir, url, fetchIncludes, writeStreams));
            } else if (value["remote"]) {
                promises.push(this.downloadIncludeRemote(cwd, stateDir, value["remote"], fetchIncludes, writeStreams));
            } else if (value["component"]) {
                const component = this.parseIncludeComponent(value["component"], gitData);
                promises.push((async () => {
                    if (!component.isLocal) {
                        await this.downloadIncludeComponent(opts, component.projectPath, component.effectiveRef, component.componentPath);
                    }
                    componentParseCache.set(index, component);
                })());
            }
        }

        await Promise.all(promises);

        for (const [index, value] of include.entries()) {
            if (value["rules"]) {
                const include_rules = value["rules"];
                const rulesResult = getRulesResult({argv, cwd, rules: include_rules, variables: opts.variables}, gitData);
                if (rulesResult.when === "never") {
                    continue;
                }
            }
            if (value["local"]) {
                validateIncludeLocal(value["local"]);
                const files = await resolveIncludeLocal(value["local"], cwd);
                if (files.length === 0) {
                    throw new AssertionError({message: `Local include file cannot be found ${value["local"]}`});
                }
                for (const localFile of files) {
                    const mergedInputs = {...value.inputs, ...globalInputs};
                    const content = await Parser.loadYaml(localFile, {inputs: mergedInputs, skipInputValidation: argv.skipInputValidation}, expandVariables, writeStreams);
                    includeDatas = includeDatas.concat(await this.init(content, opts));
                }
            } else if (value["project"]) {
                for (const fileValue of Array.isArray(value["file"]) ? value["file"] : [value["file"]]) {
                    const mergedInputs = {...value.inputs, ...globalInputs};
                    const includeDir = `${cwd}/${stateDir}/includes/${gitData.remote.host}/${value["project"]}/${value["ref"] ?? "HEAD"}`;
                    const normalizedFile = fileValue.replace(/^\/+/, "");
                    const matches = globbySync(normalizedFile, {cwd: includeDir, absolute: true}).toSorted((a, b) => Number(a > b) - Number(a < b));
                    const filePaths = matches.length > 0 ? matches : [`${includeDir}/${normalizedFile}`];
                    for (const filePath of filePaths) {
                        const fileDoc = await Parser.loadYaml(filePath, {inputs: mergedInputs, skipInputValidation: argv.skipInputValidation}, expandVariables, writeStreams);
                        // Expand local includes inside a "project"-like include
                        fileDoc["include"] = this.expandInnerLocalIncludes(fileDoc["include"], value["project"], value["ref"], opts);
                        includeDatas = includeDatas.concat(await this.init(fileDoc, opts));
                    }
                }
            } else if (value["component"]) {
                const component = componentParseCache.get(index);
                assert.ok(component !== undefined, `Internal error, component parse cache missing entry [${index}]`);
                // Gitlab allows two different file paths to include a component
                const files = [`${component.componentPath}.yml`, `${component.componentPath}/template.yml`];

                let file = null;
                for (const f of files) {
                    let searchPath = `${cwd}/${f}`;
                    if (!component.isLocal) {
                        searchPath = `${cwd}/${stateDir}/includes/${gitData.remote.host}/${component.projectPath}/${component.effectiveRef}/${f}`;
                    }
                    if (fs.existsSync(searchPath)) {
                        file = searchPath;
                    }
                }
                assert.ok(file !== null, `This GitLab CI configuration is invalid: component: \`${value["component"]}\`. One of the files [${files.join(",")}] must exist in \`${component.domain}` +
                                    (component.port ? `:${component.port}` : "") + `/${component.projectPath}\``);

                // Extract component name for component-specific inputs
                const componentName = component.componentPath.replace(/^templates\//, "");
                const fileComponentInputs = isStructured ? (fileInputs[componentName] ?? {}) : {};
                const cliComponentSpecificInputs = cliComponentInputs[componentName] ?? {};
                const mergedInputs = {...value.inputs, ...globalInputs, ...fileComponentInputs, ...cliComponentSpecificInputs};
                const fileDoc = await Parser.loadYaml(file, {inputs: mergedInputs, component, skipInputValidation: argv.skipInputValidation}, expandVariables, writeStreams);
                if (!component.isLocal) {
                    // Expand local includes inside to a "project"-like include
                    fileDoc["include"] = this.expandInnerLocalIncludes(fileDoc["include"], component.projectPath, component.effectiveRef, opts);
                }
                includeDatas = includeDatas.concat(await this.init(fileDoc, opts));
            } else if (value["template"]) {
                const {project, ref, file, domain} = this.covertTemplateToProjectFile(value["template"]);
                const fsUrl = stripUrlScheme(`https://${domain}/${project}/-/raw/${ref}/${file}`);
                const mergedInputs = {...value.inputs, ...globalInputs};
                const fileDoc = await Parser.loadYaml(
                    `${cwd}/${stateDir}/includes/${fsUrl}`, {inputs: mergedInputs, skipInputValidation: argv.skipInputValidation}, expandVariables, writeStreams,
                );
                includeDatas = includeDatas.concat(await this.init(fileDoc, opts));
            } else if (value["remote"]) {
                const fsUrl = stripUrlScheme(value["remote"]);
                const mergedInputs = {...value.inputs, ...globalInputs};
                const fileDoc = await Parser.loadYaml(
                    `${cwd}/${stateDir}/includes/${fsUrl}`, {inputs: mergedInputs, skipInputValidation: argv.skipInputValidation}, expandVariables, writeStreams,
                );
                includeDatas = includeDatas.concat(await this.init(fileDoc, opts));
            } else {
                throw new AssertionError({message: `Didn't understand include ${JSON.stringify(value)}`});
            }
        }

        includeDatas.push(gitlabData);
        return includeDatas;
    }

    static expandInclude (i: any, variables: {[key: string]: string}): any[] {
        let include = i ?? [];
        if (include && include.length == null) {
            include = [ i ];
        }
        if (typeof include === "string") {
            include = [include];
        }

        for (const [index, entry] of Object.entries(include)) {
            if (typeof entry === "string" && (entry.startsWith("https:") || entry.startsWith("http:"))) {
                include[index] = {"remote": entry};
            } else if (typeof entry === "string") {
                include[index] = {"local": entry};
            } else {
                include[index] = entry;
            }

        }

        for (const entry of include) {
            for (const [key, value] of Object.entries(entry)) {
                if (Array.isArray(value)) {
                    entry[key] = value.map((v) => expandText(v, variables));
                } else {
                    entry[key] = expandText(value, variables);
                }
            }
        }

        return include;
    }

    static covertTemplateToProjectFile (template: string): {project: string; ref: string; file: string; domain: string} {
        return {
            domain: "gitlab.com",
            project: "gitlab-org/gitlab",
            ref: "HEAD",
            file: `lib/gitlab/ci/templates/${template}`,
        };
    }

    static getGitRemoteInfo (ctx: GitRemoteInfoContext, ...args: string[]): string {
        const cmdArgs = ["git", "ls-remote", ...args];
        if (ctx.gitData.remote.schema === "git" || ctx.gitData.remote.schema === "ssh") {
            cmdArgs.push(`git@${ctx.domain}:${ctx.projectPath}`);
        } else {
            cmdArgs.push(`${ctx.gitData.remote.schema}://${ctx.domain}:${ctx.port ?? 443}/${ctx.projectPath}.git`);
        }
        const cmdStr = cmdArgs.join(" ");
        if (!(cmdStr in this.gitRemoteInfoCache)) {
            this.gitRemoteInfoCache[cmdStr] = Shell.syncSpawn(cmdArgs).stdout;
        }
        return this.gitRemoteInfoCache[cmdStr];
    };

    static parseIncludeComponent (component: string, gitData: GitData): ParsedComponent {
        assert.ok(!component.includes("://"), `This GitLab CI configuration is invalid: component: \`${component}\` should not contain protocol`);
        const pattern = /(?<domain>[^/:\s]+)(:(?<port>\d+))?\/(?<projectPath>.+)\/(?<componentName>[^@]+)@(?<ref>.+)/; // https://regexr.com/7v7hm
        const gitRemoteMatch = pattern.exec(component);
        if (gitRemoteMatch?.groups == null) throw new Error(`This is a bug, please create a github issue if this is something you're expecting to work. input: ${component}`);
        const {domain, projectPath, port, componentName, ref} = gitRemoteMatch.groups;
        const isLocalComponent = projectPath === `${gitData.remote.group}/${gitData.remote.project}` && ref === gitData.commit.SHA;
        return {
            _cache: {
                version: undefined,
                effectiveRef: undefined,
                sha: undefined,
            },
            gitData,
            domain,
            port,
            projectPath,
            componentPath: `templates/${componentName}`,
            name: componentName,
            reference: ref,
            get version () {
                if (this._cache.version === undefined) {
                    if (this.isLocal) {
                        this._cache.version = this.gitData.commit.SHA;
                    } else {
                        const semanticVersionRangesPattern = /^\d+(\.\d+)?$/;
                        if (this.reference === "~latest" || semanticVersionRangesPattern.test(this.reference)) {
                            // https://docs.gitlab.com/ci/components/#semantic-version-ranges
                            const stdout = ParserIncludes.getGitRemoteInfo(this, "--tags");
                            const tags = stdout.split("\n").map(line => line.split("\t")[1].split("/")[2]);
                            const version = resolveSemanticVersionRange(this.reference, tags);
                            assert.ok(version ?? tags.includes(this.reference), `This GitLab CI configuration is invalid: component: \`${this.name}\` - The reference (${this.reference}) is invalid`);
                            this._cache.version = version ?? null;
                        } else {
                            this._cache.version = null;
                        }
                    }
                }
                return this._cache.version;
            },
            get effectiveRef () {
                this._cache.effectiveRef ??= this.version ?? this.reference;
                return this._cache.effectiveRef;
            },
            get sha () {
                if (this._cache.sha === undefined) {
                    if (this.isLocal) {
                        this._cache.sha = this.gitData.commit.SHA;
                    } else if (/^[0-9a-f]{40}$/i.test(this.effectiveRef)) {
                        // effectiveRef may already be a sha, if so return it directly
                        this._cache.sha = this.effectiveRef;
                    } else {
                        const stdout = ParserIncludes.getGitRemoteInfo(this);
                        const lines = stdout.split("\n");
                        // annotated tags: prefer the deref'd commit sha (refs/tags/x^{})
                        const match = lines.find(line => line.endsWith(`refs/tags/${this.effectiveRef}^{}`)) ??
                            lines.find(line =>
                                line.endsWith(`refs/tags/${this.effectiveRef}`) ||
                                line.endsWith(`refs/heads/${this.effectiveRef}`),
                            );
                        assert.ok(match, `Could not resolve commit SHA for ${this.effectiveRef} in ${this.projectPath}`);
                        this._cache.sha = match.split("\t")[0];
                    }
                }
                return this._cache.sha;
            },
            isLocal: isLocalComponent,
        };
    }

    // Expand local includes inside to a "project"-like include
    static expandInnerLocalIncludes (fileIncludes: any, projectPath: string, ref: string, opts: ParserIncludesInitOptions) {
        const {argv} = opts;
        const updatedIncludes = this.expandInclude(fileIncludes, opts.variables);
        updatedIncludes.forEach((inner: any, i: number) => {
            if (!inner["local"]) return;
            if (inner["rules"]) {
                const rulesResult = getRulesResult({argv, cwd: opts.cwd, variables: opts.variables, rules: inner["rules"]}, opts.gitData);
                if (rulesResult.when === "never") {
                    return;
                }
            }
            updatedIncludes[i] = {
                project: projectPath,
                file: inner["local"].replace(/^\//, ""),
                ref: ref,
                inputs: inner.inputs ?? {},
            };
        });
        return updatedIncludes;
    }

    static async downloadIncludeRemote (cwd: string, stateDir: string, url: string, fetchIncludes: boolean, writeStreams: WriteStreams): Promise<void> {
        const fsUrl = stripUrlScheme(url);
        try {
            const target = `${cwd}/${stateDir}/includes/${fsUrl}`;
            if (await fs.pathExists(target) && !fetchIncludes) return;
            const time = process.hrtime();
            const res = await fetch(url, {headers: {"User-Agent": "gitlab-ci-local"}});
            if (!res.ok) throw new Error(`Request failed with status code ${res.status}`);
            await fs.outputFile(target, await res.text());
            writeStreams.stderr(chalk`{grey downloaded ${url} in ${prettyHrtime(process.hrtime(time))}}\n`);
        } catch (e) {
            throw new AssertionError({message: `Remote include could not be fetched ${url}\n${String(e)}`});
        }
    }

    private static async gitCloneSparseCheckout (cwd: string, stateDir: string, tmpDir: string, remote: GitData["remote"], project: string, ref: string, sparsePaths: string[]): Promise<void> {
        await fs.mkdirp(`${cwd}/${stateDir}`);
        const isCommitSha = /^[0-9a-f]{40}$/i.test(ref);
        const gitCloneBranch = (ref === "HEAD" || isCommitSha) ? "" : `--branch ${safeBashString(ref)}`;
        await Shell.bashMulti([
            `cd ${safeBashString(cwd)}/${safeBashString(stateDir)}`,
            `git clone ${gitCloneBranch} -n --depth=1 --filter=tree:0 ${safeBashString(remoteProjectUrl(remote, project))} ${safeBashString(tmpDir)}`,
            `cd ${safeBashString(tmpDir)}`,
            ...isCommitSha ? [`git fetch --depth=1 --filter=tree:0 origin ${safeBashString(ref)}`] : [],
            `git sparse-checkout set --no-cone ${sparsePaths.map((p) => safeBashString(p)).join(" ")}`,
            isCommitSha ? "git checkout FETCH_HEAD" : "git checkout",
        ], cwd);
    }

    private static safeArchiveUrl (remote: GitData["remote"], project: string): string {
        return safeBashString(`ssh://git@${remote.host}:${remote.port}/${project}.git`);
    }

    static async downloadIncludeProjectFile (opts: ParserIncludesInitOptions, project: string, ref: string, file: string): Promise<void> {
        const {cwd, stateDir, gitData, fetchIncludes, writeStreams} = opts;
        const remote = gitData.remote;
        const normalizedFile = file.replace(/^\/+/, "");
        let tmpDir = null;
        try {
            const target = `${stateDir}/includes/${remote.host}/${project}/${ref}`;
            if (await fs.pathExists(`${cwd}/${target}/${normalizedFile}`) && !fetchIncludes) return;

            // Use the same mutex as component downloads, since both write into the shared target dir
            const mutexKey = `${remote.host}/${project}/${ref}`;
            await Mutex.exclusive(mutexKey, async () => {
                // Recheck inside the critical section: a duplicate include may have satisfied the target while this call waited for the lock
                if (await fs.pathExists(`${cwd}/${target}/${normalizedFile}`) && !fetchIncludes) return;
                const time = process.hrtime();

                if (remote.schema.startsWith("http")) {
                    const ext = "tmp-" + Math.random();
                    tmpDir = `${cwd}/${target}.${ext}`;

                    await this.gitCloneSparseCheckout(cwd, stateDir, tmpDir, remote, project, ref, [normalizedFile]);

                    const matches = globbySync(normalizedFile, {cwd: tmpDir, absolute: true});
                    const filesToCopy = matches.length > 0 ? matches : [`${tmpDir}/${normalizedFile}`];
                    for (const matchedFile of filesToCopy) {
                        const relativePath = path.relative(tmpDir, matchedFile);
                        assert.ok(!relativePath.startsWith("..") && !path.isAbsolute(relativePath), `Include file path escapes the fetched project: ${normalizedFile}`);
                        await fs.copy(matchedFile, `${cwd}/${target}/${relativePath}`);
                    }
                } else {
                    const targetDirectory = `${target}/`;
                    await fs.mkdirp(`${cwd}/${target}`);
                    await Shell.bash(`set -eou pipefail; git archive --remote=${this.safeArchiveUrl(remote, project)} -- ${safeBashString(ref)} ${safeBashString(normalizedFile)} | tar -f - -xC ${safeBashString(targetDirectory)}`, cwd);
                }
                writeStreams.stderr(chalk`{grey downloaded ${project} ${ref} ${normalizedFile} in ${prettyHrtime(process.hrtime(time))}}\n`);
            });
        } catch (e) {
            throw new AssertionError({message: `Project include could not be fetched { project: ${project}, ref: ${ref}, file: ${normalizedFile} }\n${String(e)}`});
        } finally {
            if (tmpDir !== null) {
                // always cleanup temporary directory (if created)
                await fs.rm(tmpDir, {recursive: true, force: true});
            }
        }
    }

    static async downloadIncludeComponent (opts: ParserIncludesInitOptions, project: string, ref: string, componentName: string): Promise<void> {
        const {cwd, stateDir, gitData, fetchIncludes, writeStreams} = opts;
        const remote = gitData.remote;
        const files = [`${componentName}.yml`, `${componentName}/template.yml`];
        let tmpDir = null;
        try {
            const target = `${stateDir}/includes/${remote.host}/${project}/${ref}`;

            if (!fetchIncludes && (await fs.pathExists(`${cwd}/${target}/${files[0]}`) || await fs.pathExists(`${cwd}/${target}/${files[1]}`))) return;

            // Use mutex keyed on target path to prevent EEXIST races when multiple
            // components from the same project/ref are downloaded concurrently
            const mutexKey = `${remote.host}/${project}/${ref}`;
            await Mutex.exclusive(mutexKey, async () => {
                // Recheck inside the critical section: a duplicate include may have satisfied the target while this call waited for the lock
                if (!fetchIncludes && (await fs.pathExists(`${cwd}/${target}/${files[0]}`) || await fs.pathExists(`${cwd}/${target}/${files[1]}`))) return;
                const time = process.hrtime();

                if (remote.schema.startsWith("http")) {
                    const ext = "tmp-" + Math.random();
                    await fs.mkdirp(path.dirname(`${cwd}/${target}/templates`));
                    tmpDir = `${cwd}/${target}.${ext}`;

                    await this.gitCloneSparseCheckout(cwd, stateDir, tmpDir, remote, project, ref, files);

                    // create templates subdir (if it doesn't exist), as the check out may not create it
                    await fs.mkdirp(`${tmpDir}/templates`);
                    await fs.copy(`${tmpDir}/templates`, `${cwd}/${target}/templates`);
                } else {
                    // git archive fails if the paths do not exist, to work around this we use a wildcard "templates/component*.yml"
                    // this resolves to either "templates/component.yml" or "templates/component/template.yml"
                    // if both exist "templates/component.yml" will be pulled
                    // Drawback: also pulls all other .yml files from templates/component/ directory
                    const componentWildcard = `${componentName}*.yml`;
                    const targetDirectory = `${target}/`;
                    await fs.mkdirp(`${cwd}/${target}`);
                    await Shell.bash(`set -eou pipefail; git archive --remote=${this.safeArchiveUrl(remote, project)} -- ${safeBashString(ref)} ${safeBashString(componentWildcard)} | tar -f - -xC ${safeBashString(targetDirectory)}`, cwd);
                }
                writeStreams.stderr(chalk`{grey downloaded ${project} ${ref} ${componentName} in ${prettyHrtime(process.hrtime(time))}}\n`);
            });
        } catch (e) {
            throw new AssertionError({message: `Component include could not be fetched { project: ${project}, ref: ${ref}, file: ${files.join(",")} }\n${String(e)}`});
        } finally {
            if (tmpDir !== null) {
                // always cleanup temporary directory (if created)
                await fs.rm(tmpDir, {recursive: true, force: true});
            }
        }
    }

    static readonly memoLocalRepoFiles = (() => {
        const cache = new Map<string, string[]>();
        return async (repoPath: string) => {
            let result = cache.get(repoPath);
            if (result !== undefined) return result;

            const lsFilesRes = await Shell.bash("git ls-files --deduplicate", repoPath);
            if (lsFilesRes.exitCode !== 0) {
                throw new Error(`Failed to list tracked files in ${repoPath}: ${lsFilesRes.stderr}`);
            }
            result = lsFilesRes.stdout.split("\n").map(p => `${repoPath}/${p}`);
            cache.set(repoPath, result);
            return result;
        };
    })();
}

export function validateIncludeLocal (filePath: string) {
    assert.ok(!filePath.startsWith("./"), `\`${filePath}\` for include:local is invalid. Gitlab does not support relative path (ie. cannot start with \`./\`).`);
    assert.ok(!filePath.includes(".."), `\`${filePath}\` for include:local is invalid. Gitlab does not support directory traversal.`);
}

export function resolveSemanticVersionRange (range: string, gitTags: string[]) {
    /** sorted list of tags thats compliant to semantic version where index 0 is the latest */
    const sanitizedSemverTags = semver.rsort(
        gitTags.filter(s => semver.valid(s)),
    );

    const found = sanitizedSemverTags.find(t => {
        if (range === "~latest") {
            const semverParsed = semver.parse(t);
            assert.ok(semverParsed);
            return (semverParsed.prerelease.length === 0 && semverParsed.build.length === 0);
        }
        return semver.satisfies(t, range);

    });
    return found;
}

export async function resolveIncludeLocal (pattern: string, cwd: string) {
    const repoFiles = await ParserIncludes.memoLocalRepoFiles(cwd);

    if (!pattern.startsWith("/")) pattern = `/${pattern}`; // Ensure pattern starts with `/`
    pattern = `${cwd}${pattern}`;

    // escape all special regex metacharacters
    pattern = pattern.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);

    // `**` matches anything
    const anything = ".*?";
    pattern = pattern.replaceAll(String.raw`\*\*`, anything);

    // `*` matches anything except for `/`
    const anything_but_not_slash = "([^/])*?";
    pattern = pattern.replaceAll(String.raw`\*`, anything_but_not_slash);

    const re2js = RE2JS.compile(`^${pattern}`);
    return repoFiles.filter((f: any) => re2js.matches(f));
}

export function remoteProjectUrl (remote: {schema: string; host: string; port: string}, project: string) {
    const defaultPort = remote.schema === "http" ? "80" : "443";
    const port = remote.port === defaultPort ? "" : `:${remote.port}`;
    return `${remote.schema}://${remote.host}${port}/${project}.git`;
}

function stripUrlScheme (url: string): string {
    return url.replaceAll(/^https:\/\//g, "").replaceAll(/^http:\/\//g, "");
}

function isStructuredInputsFile (fileInputs: {[key: string]: any}): boolean {
    return fileInputs._global !== undefined || Object.keys(fileInputs).some(k => !k.startsWith("_") && typeof fileInputs[k] === "object" && fileInputs[k] !== null && !Array.isArray(fileInputs[k]));
}

export function getGlobalFileInputs (fileInputs: {[key: string]: any}): {[key: string]: any} {
    return isStructuredInputsFile(fileInputs) ? (fileInputs._global ?? {}) : {...fileInputs};
}
