import chalk from "chalk-template";
import * as dotenv from "dotenv";
import fs from "fs-extra";
import {Readable} from "node:stream";
import {StringDecoder} from "node:string_decoder";
import {RE2JS} from "re2js";
import {Shell, safeBashString} from "./shell.js";
import {expandText, expandVariables} from "./expand.js";
import {getRulesResult} from "./rules.js";
import {slugify} from "./predefined-variables.js";
import {prettyHrtime} from "./pretty-hrtime.js";
import {rsyncTrackedFiles} from "./rsync-tracked-files.js";
import {gclRegistryPrefix} from "./docker-registry.js";
import {WriteStreams} from "./write-streams.js";
import {GitData} from "./git-data.js";
import assert, {AssertionError} from "node:assert";
import {Mutex} from "./mutex.js";
import {Argv} from "./argv.js";
import {execa} from "execa";
import {CICDVariable, findEnvMatchedVariables} from "./variables-from-files.js";
import {GitlabRunnerCPUsPresetValue, GitlabRunnerMemoryPresetValue, GitlabRunnerPresetValues} from "./gitlab-preset.js";
import {handler} from "./handler.js";
import * as yaml from "js-yaml";
import {Parser} from "./parser.js";
import {insertPowerShellStatusChecks} from "./powershell-script.js";
import {resolveIncludeLocal, validateIncludeLocal} from "./parser-includes.js";
import {globbySync} from "globby";
import {matchAllRE2JS} from "./re2js-match.js";
import terminalLink from "terminal-link";
import * as crypto from "node:crypto";
import * as path from "node:path";

const GCL_SHELL_PROMPT_PLACEHOLDER = "<gclShellPromptPlaceholder>";
interface JobOptions {
    argv: Argv;
    writeStreams: WriteStreams;
    data: any;
    name: string;
    baseName: string;
    pipelineIid: number;
    gitData: GitData;
    globalVariables: {[name: string]: string};
    variablesFromFiles: {[name: string]: CICDVariable};
    predefinedVariables: {[name: string]: any};
    matrixVariables: {[key: string]: string} | null;
    nodeIndex: number | null;
    nodesTotal: number;
    expandVariables: boolean;
}

interface Cache {
    policy: "pull" | "pull-push" | "push";
    key: string | {files: string[]};
    paths: string[];
    when: "on_success" | "on_failure" | "always";
}

export interface Service {
    name: string;
    entrypoint: string[] | null;
    command: string[] | null;
    alias: string | null;
    variables: {[name: string]: string};
}

export interface Need {
    job: string;
    artifacts: boolean;
    optional?: boolean;
    ref?: string;
    pipeline?: string;
    project?: string;
    parallel?: {matrix: {[key: string]: string | number | (string | number)[]}[]};
}

const isGlob = (str: string) => /[*?{}(|)[\]]/.test(str);

const dateFormatter = new Intl.DateTimeFormat(undefined, {
    year: undefined,
    month: undefined,
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
    hour12: false,
});

export type JobRule = {
    if?: string;
    when?: string;
    changes?: string[] | {paths: string[]};
    exists?: string[] | {paths: string[]};
    allow_failure?: boolean;
    variables?: {[name: string]: string};
    needs?: any[];
};

const onLines = (readable: Readable, onLine: (line: string) => void) => {
    const decoder = new StringDecoder("utf8");
    let rest = "";
    readable.on("data", (chunk: Buffer) => {
        const lines = (rest + decoder.write(chunk)).split(/\r?\n/);
        rest = lines.pop() ?? "";
        lines.forEach(onLine);
    });
    readable.on("end", () => {
        rest += decoder.end();
        if (rest) onLine(rest);
    });
};

export class Job {
    private generateJobId (): number {
        return Math.floor(Math.random() * 1000000);
    }

    static readonly illegalJobNames = new Set([
        "include", "local_configuration", "image", "services",
        "stages", "before_script", "default",
        "after_script", "variables", "cache", "workflow", "page:deploy",
    ]);

    readonly argv: Argv;
    readonly name: string;
    readonly baseName: string;
    readonly matrixVariables: {[key: string]: string} | null;
    readonly dependencies: string[] | null;
    readonly environment?: {name: string; url: string | null; deployment_tier: string | null; action: string | null};
    readonly jobId: number;
    readonly rules?: JobRule[];

    readonly allowFailure: boolean | {
        exit_codes: number | number[];
    };
    readonly when: string;
    readonly exists: string[];
    readonly pipelineIid: number;
    readonly gitData: GitData;
    readonly inherit: {
        variables?: boolean | string[];
    };

    private _dotenvVariables: {[key: string]: string} = {};
    private _prescriptsExitCode: number | null = null;
    private _afterScriptsExitCode = 0;
    private _coveragePercent: string | null = null;
    private _running = false;
    private _containerId: string | null = null;
    private _serviceNetworkId: string | null = null;
    private _longRunningSilentTimeout: NodeJS.Timeout = -1 as any;
    private _producers: {name: string; dotenv: string | null}[] | null = null;
    private _jobNamePad: number | null = null;
    private _ciProjectDir: string | null = null;
    private _startTime?: [number, number];
    private _endTime?: [number, number];

    private readonly _filesToRm: string[] = [];
    private readonly _globalVariables: {[key: string]: string} = {};
    private readonly _variables: {[key: string]: string} = {};
    private readonly _containersToClean: string[] = [];
    private readonly _containerVolumeNames: string[] = [];
    private readonly jobData: any;
    private readonly writeStreams: WriteStreams;

    constructor (opt: JobOptions) {
        const jobData = opt.data;
        const jobVariables = jobData.variables ?? {};
        const variablesFromFiles = opt.variablesFromFiles;
        const argv = opt.argv;
        const cwd = argv.cwd;
        const argvVariables = argv.variable;
        const shouldExpandVariables = opt.expandVariables ?? true;

        this.argv = argv;
        this.writeStreams = opt.writeStreams;
        this.gitData = opt.gitData;
        this.name = opt.name;
        this.baseName = opt.baseName;
        this.matrixVariables = opt.matrixVariables;
        this.jobId = this.generateJobId();
        this.jobData = opt.data;
        this.pipelineIid = opt.pipelineIid;
        this._globalVariables = opt.globalVariables;

        this.inherit = {};
        this.inherit.variables = this.jobData.inherit?.variables ?? true;

        this.when = jobData.when ?? "on_success";
        this.exists = jobData.exists ?? [];
        this.allowFailure = jobData.allow_failure ?? false;
        this.dependencies = jobData.dependencies ?? null;
        this.rules = jobData.rules ?? null;
        if (typeof jobData.environment === "string") {
            this.environment = {name: jobData.environment, url: null, deployment_tier: null, action: null};
        } else if (jobData.environment) {
            this.environment = {...jobData.environment};
        } else {
            this.environment = jobData.environment;
        }

        const matrixVariables = opt.matrixVariables ?? {};
        const fileVariables = findEnvMatchedVariables(variablesFromFiles, this.fileVariablesDir);
        const predefinedVariables = this._predefinedVariables(opt);
        this._variables = {...predefinedVariables, ...this.globalVariables, ...jobVariables, ...matrixVariables, ...fileVariables, ...argvVariables};

        if (this.rules && shouldExpandVariables) {
            const expanded = expandVariables(this._variables);

            // Expand variables in rules:changes
            this.rules.forEach((rule, ruleIdx, rules) => {
                const changes = Array.isArray(rule.changes) ? rule.changes : rule.changes?.paths;
                if (!changes) {
                    return;
                }

                changes.forEach((change, changeIdx) => {
                    changes[changeIdx] = expandText(change, expanded);
                });
                rules[ruleIdx].changes = changes;
            });

            // Expand variables in rules:exists
            this.rules.forEach((rule) => {
                // The object form shares this array with rule.exists.paths, so
                // expanding in place is enough and leaves project/ref alone.
                const exists = Array.isArray(rule.exists) ? rule.exists : rule.exists?.paths;
                if (!exists) {
                    return;
                }
                exists.forEach((exist, existId) => {
                    exists[existId] = expandText(exist, expanded);
                });
            });
        }

        let ruleVariables: {[name: string]: string} | undefined;
        // Set {when, allowFailure} based on rules result
        if (this.rules) {
            const ruleResult = getRulesResult({argv, cwd, rules: this.rules, variables: this._variables}, this.gitData, this.when, jobData.allow_failure);
            this.when = ruleResult.when;
            this.allowFailure = ruleResult.allowFailure;
            ruleVariables = ruleResult.variables;
            if (ruleResult.needs) {
                this.jobData["needs"] = ruleResult.needs;
            }
            this._variables = {...this._variables, ...ruleVariables, ...argvVariables};
        }

        // Find environment matched variables
        if (this.environment && shouldExpandVariables) {
            const expanded = expandVariables(this._variables);
            const envNameBeforeExpansion = this.environment.name;
            this.environment.name = expandText(this.environment.name, expanded);
            if (this.environment.name !== envNameBeforeExpansion) {
                // Regenerate CI_ENVIRONMENT_SLUG based on env name if it changed after expansion
                predefinedVariables["CI_ENVIRONMENT_SLUG"] = this._generateEnvironmentSlug(this.environment.name);
            }
            this.environment.url = expandText(this.environment.url, expanded);
        }
        const envMatchedVariables = findEnvMatchedVariables(variablesFromFiles, this.fileVariablesDir, this.environment);

        const userDefinedVariables = {...this.globalVariables, ...jobVariables, ...matrixVariables, ...ruleVariables, ...envMatchedVariables, ...argvVariables};
        this.discourageOverridingOfPredefinedVariables(predefinedVariables, userDefinedVariables, argv.ignorePredefinedVars);

        // Merge and expand after finding env matched variables
        this._variables = {...predefinedVariables, ...userDefinedVariables};
        // Delete variables the user intentionally wants unset
        for (const unsetVariable of argv.unsetVariables) {
            delete this._variables[unsetVariable];
        }
        // Set GCL_PROJECT_DIR_ON_HOST if docker image
        if (this.imageName(this._variables)) {
            this._variables = {...this._variables, GCL_PROJECT_DIR_ON_HOST: cwd};
        }

        assert.ok(this.scripts || this.trigger, chalk`{blueBright ${this.name}} must have script specified`);

        assert.ok(!(this.interactive && !this.argv.shellExecutorNoImage), chalk`${this.formattedJobName} @Interactive decorator cannot be used with --no-shell-executor-no-image`);

        if (this.interactive && (this.when !== "manual" || this.imageName(this._variables) !== null)) {
            throw new AssertionError({message: `${this.formattedJobName} @Interactive decorator cannot have image: and must be when:manual`});
        }

        if (this.injectSSHAgent && this.imageName(this._variables) === null) {
            throw new AssertionError({message: `${this.formattedJobName} @InjectSSHAgent can only be used with image:`});
        }

        const expanded = expandVariables(this._variables);
        for (const [i, c] of Object.entries<any>(this.cache)) {
            c.policy = expandText(c.policy, expanded);
            assert.ok(["pull", "push", "pull-push"].includes(c.policy), chalk`{blue ${this.name}} cache[${i}].policy is not 'pull', 'push' or 'pull-push'`);
            assert.ok(["on_success", "on_failure", "always"].includes(c.when), chalk`{blue ${this.name}} cache[${i}].when is not 'on_success', 'on_failure' or 'always'`);
            assert.ok(Array.isArray(c.paths), chalk`{blue ${this.name}} cache[${i}].paths must be array`);
        }

        for (const [i, s] of Object.entries<any>(this.services)) {
            assert.ok(s.name, chalk`{blue ${this.name}} services[${i}].name is undefined`);
            assert.ok(!s.command || Array.isArray(s.command), chalk`{blue ${this.name}} services[${i}].command must be an array`);
            assert.ok(!s.entrypoint || Array.isArray(s.entrypoint), chalk`{blue ${this.name}} services[${i}].entrypoint must be an array`);
        }

        assert.ok(!this.artifacts?.paths || Array.isArray(this.artifacts.paths), chalk`{blue ${this.name}} artifacts.paths must be an array`);

        if (this.imageName(this._variables) && argv.mountCache) {
            for (const c of this.cache) {
                c.paths.forEach((p) => {
                    const cachePath = expandText(p, expanded);
                    assert.ok(!cachePath.includes("*"), chalk`{blue ${this.name}} cannot have * in cache paths, when --mount-cache is enabled`);
                });
            }
        }
    }

    /**
     *  Warn when overriding of predefined variables is detected
     */
    private discourageOverridingOfPredefinedVariables (predefinedVariables: {[name: string]: string}, userDefinedVariables: {[name: string]: string}, whiteListedPredefinedVariablesKeys: string[]) {
        const predefinedVariablesKeys = Object.keys(predefinedVariables);
        const userDefinedVariablesKeys = Object.keys(userDefinedVariables);

        const overridingOfPredefinedVariables = userDefinedVariablesKeys.filter(ele => predefinedVariablesKeys.includes(ele) && !whiteListedPredefinedVariablesKeys.includes(ele));
        if (overridingOfPredefinedVariables.length === 0) {
            return;
        }

        const linkToGitlab = "https://gitlab.com/gitlab-org/gitlab/-/blob/v17.7.1-ee/doc/ci/variables/predefined_variables.md?plain=1&ref_type=tags#L15-16";
        this.writeStreams.memoStdout(chalk`
{bgYellowBright  WARN } ${terminalLink("Avoid overriding predefined variables", linkToGitlab)} [{bold ${overridingOfPredefinedVariables}}] as it can cause the pipeline to behave unexpectedly.
If you know what you're doing and would like to suppress this warning, use one of the following methods:
\t• via cli options
\t\t• --ignore-predefined-vars ${overridingOfPredefinedVariables}
\t• via environment variable
\t\t• GCL_IGNORE_PREDEFINED_VARS=${overridingOfPredefinedVariables}
`);
    }

    /**
     * Get the predefinedVariables that's enriched with the additional info that's only available when constructing
     */
    private _predefinedVariables (opt: JobOptions) {
        const argv = this.argv;
        const cwd = argv.cwd;
        const stateDir = this.argv.stateDir;
        const gitData = this.gitData;

        let ciBuildsDir: string;
        if (this.jobData["image"]) {
            ciBuildsDir = "/builds";
            this.ciProjectDir = `${ciBuildsDir}/${gitData.remote.group}/${gitData.remote.project}`;
        } else if (argv.shellIsolation) {
            ciBuildsDir = `${cwd}/${stateDir}/builds/${this.safeJobName}`;
            this.ciProjectDir = ciBuildsDir;
        } else {
            ciBuildsDir = cwd;
            this.ciProjectDir = ciBuildsDir;
        }

        const predefinedVariables = opt.predefinedVariables;

        predefinedVariables["CI_JOB_ID"] = `${this.jobId}`;
        predefinedVariables["CI_PIPELINE_ID"] = `${this.pipelineIid + 1000}`;
        predefinedVariables["CI_PIPELINE_IID"] = `${this.pipelineIid}`;
        predefinedVariables["CI_JOB_NAME"] = this.name;
        predefinedVariables["CI_JOB_NAME_SLUG"] = slugify(this.name);
        predefinedVariables["CI_JOB_STAGE"] = this.stage;
        predefinedVariables["CI_BUILDS_DIR"] = ciBuildsDir;
        predefinedVariables["CI_PROJECT_DIR"] = this.ciProjectDir;
        predefinedVariables["CI_JOB_URL"] = `${predefinedVariables["CI_SERVER_URL"]}/${gitData.remote.group}/${gitData.remote.project}/-/jobs/${this.jobId}`; // Changes on rerun.
        predefinedVariables["CI_PIPELINE_URL"] = `${predefinedVariables["CI_SERVER_URL"]}/${gitData.remote.group}/${gitData.remote.project}/pipelines/${this.pipelineIid}`;
        predefinedVariables["CI_ENVIRONMENT_NAME"] = this.environment?.name ?? "";
        predefinedVariables["CI_ENVIRONMENT_SLUG"] = this.environment?.name ? this._generateEnvironmentSlug(this.environment.name) : "";
        predefinedVariables["CI_ENVIRONMENT_URL"] = this.environment?.url ?? "";
        predefinedVariables["CI_ENVIRONMENT_TIER"] = this.environment?.deployment_tier ?? "";
        predefinedVariables["CI_ENVIRONMENT_ACTION"] = this.environment?.action ?? "";

        if (opt.nodeIndex !== null) {
            predefinedVariables["CI_NODE_INDEX"] = `${opt.nodeIndex}`;
        }
        predefinedVariables["CI_NODE_TOTAL"] = `${opt.nodesTotal}`;
        predefinedVariables["CI_REGISTRY"] = predefinedVariables["CI_REGISTRY"] = this.argv.registry ? gclRegistryPrefix : `local-registry.${this.gitData.remote.host}`;
        predefinedVariables["CI_REGISTRY_IMAGE"] = `$CI_REGISTRY/${predefinedVariables["CI_PROJECT_PATH"].toLowerCase()}`;
        return predefinedVariables;
    }

    /**
     * Generates a compliant slug for an environment name.
     * See: https://gitlab.com/gitlab-org/gitlab/-/blob/fc31e7ac344e53ebae182ea1dca183bdc0e2ea71/lib/gitlab/slug/environment.rb
     *
     * The slug:
     * - Contains only lowercase letters (a-z), numbers (0-9), and '-'.
     * - Begins with a letter.
     * - Has a maximum length of 24 characters.
     * - Does not end with '-'.
     *
     * @param name The original environment name.
     * @returns A compliant environment slug.
     */
    private _generateEnvironmentSlug (name: string): string {
        // 1. Lowercase, replace non-alphanumeric with '-', and squeeze repeating '-'
        let slug = name
            .toLowerCase()
            .replaceAll(/[^a-z0-9]/g, "-")
            .replaceAll(/-+/g, "-");

        // 2. Must start with a letter
        if (!/^[a-z]/.test(slug)) {
            slug = `env-${slug}`;
        }

        // 3. If it's too long or was modified, shorten and add a hash suffix
        if (slug.length > 24 || slug !== name) {
            // Truncate to 17 chars (leaving room for '-' + 6-char hash)
            slug = slug.slice(0, 17);

            // Ensure it ends with a dash before adding the suffix
            if (!slug.endsWith("-")) {
                slug += "-";
            }

            // Create the 6-char suffix from a hash of the *original* name
            const hexHash = crypto
                .createHash("sha256")
                .update(name)
                .digest("hex");

            // Use BigInt for safe conversion from hex -> base36
            const suffix = BigInt(`0x${hexHash}`).toString(36).slice(-6);

            return slug + suffix;
        }

        // 4. If it was short and unmodified, just ensure it doesn't end with '-'
        return slug.replace(/-$/, "");
    }

    get jobStatus () {
        if (this.preScriptsExitCode == null) return "pending";
        if (this.preScriptsExitCode === 0) return "success";

        let allowedExitCodes = [0];
        const allowFailure = this.allowFailure;
        switch (typeof allowFailure) {
            case "boolean":
                if (allowFailure) {
                    allowedExitCodes = [this.preScriptsExitCode];
                }
                break;
            case "object":
                if (Array.isArray(allowFailure.exit_codes)) {
                    allowedExitCodes = allowFailure.exit_codes;
                } else {
                    allowedExitCodes = [allowFailure.exit_codes];
                }
                break;
            default:
                throw new Error(`Unexpected type:  ${typeof allowFailure}`);
        }

        return allowedExitCodes.includes(this.preScriptsExitCode) ? "warning" : "failed";
    }

    get artifactsToSource () {
        if (this.jobData["gclArtifactsToSource"] != null) return this.jobData["gclArtifactsToSource"];
        return this.argv.artifactsToSource;
    }

    get prettyDuration () {
        if (this._endTime) {
            return prettyHrtime(this._endTime);
        }

        return this._startTime ?
            prettyHrtime(process.hrtime(this._startTime)) :
            "0 ms";
    }

    get formattedJobName () {
        let prefix = "";
        if (this.argv.childPipelineDepth > 0) prefix = "\t".repeat(this.argv.childPipelineDepth) + `[${this.argv.variable.GCL_TRIGGERER}] -> `;
        const timestampPrefix = this.argv.showTimestamps ?
            `[${dateFormatter.format(new Date())} ${this.prettyDuration.padStart(7)}] ` :
            "";

        // [16:33:19 1.37 min] my-job     > hello world
        return chalk`${timestampPrefix}{blueBright ${prefix}${this.name.padEnd(this.jobNamePad)}}`;
    }

    get safeJobName () {
        return safeDockerString(this.name);
    }

    get needs (): Need[] | null {
        return this.jobData["needs"] ?? null;
    }

    get certVolumeName (): string {
        return `gcl-${this.safeJobName}-${this.jobId}-cert`;
    }

    get buildVolumeName (): string {
        return `gcl-${this.safeJobName}-${this.jobId}-build`;
    }

    get tmpVolumeName (): string {
        return `gcl-${this.safeJobName}-${this.jobId}-tmp`;
    }

    get services (): Service[] {
        const services: Service[] = [];
        if (!this.jobData["services"]) return [];

        for (const service of Object.values<any>(this.jobData["services"])) {
            const expanded = expandVariables({...this._variables, ...this._dotenvVariables, ...service["variables"]});
            let serviceName = expandText(service["name"], expanded);
            if (serviceName === "") continue;
            serviceName = serviceName.includes(":") ? serviceName : `${serviceName}:latest`;
            services.push({
                name: serviceName,
                entrypoint: service["entrypoint"] ?? null,
                command: service["command"] ?? null,
                variables: expanded,
                alias: expandText(service["alias"], expanded) ?? null,
            });
        }
        return services;
    }

    set ciProjectDir (ciProjectDir: string) {
        assert.ok(this._ciProjectDir == null, "this._ciProjectDir can only be set once");
        this._ciProjectDir = ciProjectDir;
    }
    get ciProjectDir () {
        assert.ok(this._ciProjectDir, "attempted to access this._ciProjectDir before it is initialized");
        return this._ciProjectDir;
    }

    set jobNamePad (jobNamePad: number) {
        assert.ok(this._jobNamePad == null, "this._jobNamePad can only be set once");
        this._jobNamePad = jobNamePad;
    }

    get jobNamePad (): number {
        return this._jobNamePad ?? 0;
    }

    get producers (): {name: string; dotenv: string | null}[] | null {
        return this._producers;
    }

    set producers (producers: {name: string; dotenv: string | null}[] | null) {
        assert.ok(this._producers == null, "this._producers can only be set once");
        this._producers = producers;
    }

    get stage (): string {
        return this.jobData["stage"] ?? "test";
    }

    get interactive (): boolean {
        return this.jobData["gclInteractive"] ?? false;
    }

    get injectSSHAgent (): boolean {
        return this.jobData["gclInjectSSHAgent"] ?? false;
    }

    get description (): string {
        return this.jobData["gclDescription"] ?? "";
    }

    get artifacts (): {paths: string[]; exclude?: string[]; reports?: {dotenv?: string}; when?: string} | null {
        return this.jobData["artifacts"];
    }

    deleteArtifacts () {
        delete this.jobData["artifacts"];
    }

    get cache (): Cache[] {
        return this.jobData["cache"] ?? [];
    }

    public async getUniqueCacheName (cwd: string, expanded: {[key: string]: string}, cacheIndex: number) {
        const getCachePrefix = (index: number) => {
            const prefix = this.jobData["cache"][index]["key"]["prefix"];
            if (prefix) {
                return `${index}_${expandText(prefix, expanded)}-`;
            }

            const filenames = this.jobData["cache"][index]["key"]["files"].map((p: string) => {
                const expandP = expandText(p, expanded);
                return expandP.split(".")[0];
            }).join("_");
            return `${index}_${filenames}-`;
        };

        const key = this.jobData["cache"][cacheIndex].key;

        if (typeof key === "string" || key == null) {
            return expandText(key ?? "default", expanded);
        }

        const files = key["files"].map((f: string) => {
            let filePath = expandText(f, expanded);
            if (filePath.startsWith(`${this.ciProjectDir}/`)) {
                filePath = filePath.slice(`${this.ciProjectDir}/`.length);
            }
            return `${cwd}/${filePath}`;
        });
        const checksums = await Promise.all(files.map(async (file: string) => {
            if (! fs.pathExistsSync(file)) return path.relative(cwd, file); // must use relative path here, so that checksum can be deterministic when running the unit tests
            return crypto.createHash("sha256").update(await fs.readFile(file)).digest("hex");
        }));
        return getCachePrefix(cacheIndex) + crypto.createHash("sha256").update(checksums.join("")).digest("hex");
    }

    get beforeScripts (): string[] {
        const beforeScripts = this.jobData["before_script"] ?? [];
        return typeof beforeScripts === "string" ? [beforeScripts] : beforeScripts;
    }

    get afterScripts (): string[] {
        const afterScripts = this.jobData["after_script"] ?? [];
        return typeof afterScripts === "string" ? [afterScripts] : afterScripts;
    }

    get scripts (): string[] {
        const script = this.jobData["script"];
        return typeof script === "string" ? [script] : script;
    }

    get trigger (): any {
        return this.jobData["trigger"];
    }

    async startTriggerPipeline (): Promise<boolean> {
        this.writeStreams.memoStdout(chalk`{bgYellowBright  WARN } downstream pipeline is experimental in gitlab-ci-local\n`);
        await this.fetchTriggerInclude();
        const expandedVariables = expandVariables(this._variables);
        const variablesForDownstreamPipeline = Object.keys({...this.globalVariables, ...this.jobData.variables}).map((key) => `${key}=${expandedVariables[key] ?? ""}`);

        const gclTriggerer = this.argv.variable["GCL_TRIGGERER"] ?
            `${this.argv.variable["GCL_TRIGGERER"]} -> ${this.name}` :
            this.name;
        const childJobs: Job[] = [];
        await handler({
            ...Object.fromEntries(this.argv.map),
            job: [],
            stage: null,
            file: `${this.argv.stateDir}/includes/triggers/${this.name}.yml`,
            variable: [
                chalk`GCL_TRIGGERER=${gclTriggerer}`,
                "CI_PIPELINE_SOURCE=parent_pipeline",
            ].concat(variablesForDownstreamPipeline),
        }, this.writeStreams, childJobs, this.argv.childPipelineDepth + 1);

        const strategy = this.trigger.strategy;
        if (strategy !== "depend" && strategy !== "mirror") return false;

        const failedJobs = childJobs.filter(job => job.finished && job.jobStatus === "failed");
        if (failedJobs.length === 0) return false;

        const outputLogFilePath = `${this.argv.cwd}/${this.argv.stateDir}/output/${this.safeJobName}.log`;
        const failedJobNames = failedJobs.map(job => job.name).join(", ");
        await fs.outputFile(outputLogFilePath, `Downstream pipeline failed: ${failedJobNames}\n`);
        return true;
    }

    get preScriptsExitCode () {
        return this._prescriptsExitCode;
    }

    get afterScriptsExitCode () {
        return this._afterScriptsExitCode;
    }

    get started () {
        return this._running || this._prescriptsExitCode !== null;
    }

    get finished () {
        return !this._running && this._prescriptsExitCode !== null;
    }

    get coveragePercent (): string | null {
        return this._coveragePercent;
    }

    get fileVariablesDir () {
        return `/tmp/gitlab-ci-local-file-variables-${this._variables["CI_PROJECT_PATH_SLUG"]}-${this.jobId}`;
    }

    get globalVariables () {
        if (this.inherit.variables === false) {
            return {};
        } else if (Array.isArray(this.inherit.variables)) {
            const inheritVariables = this.inherit.variables;
            return Object.fromEntries(
                Object.entries(this._globalVariables).filter(([k]) => inheritVariables.includes(k)),
            );
        }
        return this._globalVariables;
    }

    async start (): Promise<void> {
        if (this.trigger) {
            const childFailed = await this.startTriggerPipeline();
            this._prescriptsExitCode = childFailed ? 1 : 0;
            return;
        }

        this._running = true;

        const argv = this.argv;
        this._startTime = process.hrtime();
        this._variables["CI_JOB_STARTED_AT"] = new Date().toISOString().split(".")[0] + "Z";
        const writeStreams = this.writeStreams;
        this._dotenvVariables = await this.initProducerReportsDotenvVariables(writeStreams, expandVariables(this._variables));
        const expanded = Object.fromEntries(Object.entries(expandVariables({...this._variables, ...this._dotenvVariables})).map(([k, v]) => [k, expandText(v, {})]));
        const imageName = this.imageName(expanded);
        const imagePlatform = this.imagePlatform(expanded);
        const helperImageName = argv.helperImage;
        const safeJobName = this.safeJobName;

        const outputLogFilePath = `${argv.cwd}/${argv.stateDir}/output/${safeJobName}.log`;
        await fs.ensureFile(outputLogFilePath);
        await fs.truncate(outputLogFilePath);

        if (!this.interactive) {
            writeStreams.stdout(chalk`${this.formattedJobName} {magentaBright starting} ${imageName ?? "shell"} ({yellow ${this.stage}})\n`);
        }

        if (imageName) {
            await this.pullImage(writeStreams, imageName, imagePlatform);

            const buildVolumeName = this.buildVolumeName;
            const tmpVolumeName = this.tmpVolumeName;
            const fileVariablesDir = this.fileVariablesDir;

            this._containerVolumeNames.push(buildVolumeName, tmpVolumeName);
            const volumeCreatePromises = [
                Shell.spawn([this.argv.containerExecutable, "volume", "create", (buildVolumeName)], argv.cwd),
                Shell.spawn([this.argv.containerExecutable, "volume", "create", (tmpVolumeName)], argv.cwd),
            ];
            if (this.argv.volume.some(v => v.startsWith("%gcl-cert%:"))) {
                this._containerVolumeNames.push(this.certVolumeName);
                volumeCreatePromises.push(Shell.spawn([this.argv.containerExecutable, "volume", "create", this.certVolumeName], argv.cwd));
            }
            await Promise.all(volumeCreatePromises);

            const time = process.hrtime();
            this.refreshLongRunningSilentTimeout(writeStreams);

            let chownOpt = "0:0";
            let chmodOpt = "a+rw";
            if (!this.argv.umask) {
                const {stdout} = await Shell.spawn([this.argv.containerExecutable, "run", "--rm", "--entrypoint", "sh", imageName, "-c", "echo \"$(id -u):$(id -g)\""]);
                chownOpt = stdout;
                if (chownOpt === "0:0") {
                    chmodOpt = "g-w";
                }
            }
            if (helperImageName) {
                await this.pullImage(writeStreams, helperImageName);
            }

            const helperContainerArgs = [
                this.argv.containerExecutable, "create", "--user=0:0",
                `--volume=${buildVolumeName}:${this.ciProjectDir}`,
                `--volume=${tmpVolumeName}:${this.fileVariablesDir}`,
            ];

            if (this.argv.caFile) {
                const caFilePath = path.isAbsolute(this.argv.caFile) ? this.argv.caFile : path.resolve(this.argv.cwd, this.argv.caFile);
                if (await fs.pathExists(caFilePath)) {
                    helperContainerArgs.push(`--volume=${caFilePath}:/etc/ssl/certs/ca-certificates.crt:ro`);
                }
            }

            helperContainerArgs.push(helperImageName, "sh", "-c", `chown ${chownOpt} -R ${this.ciProjectDir} && chmod ${chmodOpt} -R ${this.ciProjectDir} && chown ${chownOpt} -R /tmp/ && chmod ${chmodOpt} -R /tmp/`);

            const {stdout: containerId} = await Shell.spawn(helperContainerArgs, argv.cwd);
            this._containersToClean.push(containerId);
            if (await fs.pathExists(fileVariablesDir)) {
                await Shell.spawn([this.argv.containerExecutable, "cp", `${fileVariablesDir}/.`, `${containerId}:${fileVariablesDir}`], argv.cwd);
                this.refreshLongRunningSilentTimeout(writeStreams);
            }
            await Shell.spawn([this.argv.containerExecutable, "cp", `${argv.stateDir}/builds/.docker/.`, `${containerId}:${this.ciProjectDir}`], argv.cwd);
            await Shell.spawn([this.argv.containerExecutable, "start", "--attach", containerId], argv.cwd);
            await Shell.spawn([this.argv.containerExecutable, "rm", "-vf", containerId], argv.cwd);
            const endTime = process.hrtime(time);
            writeStreams.stdout(chalk`${this.formattedJobName} {magentaBright copied to ${this.argv.containerExecutable} volumes} in {magenta ${prettyHrtime(endTime)}}\n`);
        }

        if (this.services?.length) {
            // `host` and `none` networks do not work with services because aliases only work for
            // user defined networks.
            for (const network of this.argv.network) {
                if (["host", "none"].includes(network)) {
                    throw new AssertionError({message: `Cannot add service network alias with network mode '${network}'`});
                }
            }

            await this.createDockerNetwork(`gitlab-ci-local-${this.jobId}`);

            await Promise.all(
                this.services.map(async (service, serviceIndex) => {
                    const serviceName = service.name;
                    await this.pullImage(writeStreams, serviceName);
                    const serviceContainerId = await this.startService(writeStreams, expandVariables({...expanded, ...service.variables}), service);
                    const serviceContainerLogFile = `${argv.cwd}/${argv.stateDir}/services-output/${this.safeJobName}/${serviceName}-${serviceIndex}.log`;
                    await this.serviceHealthCheck(writeStreams, service, serviceIndex, serviceContainerLogFile);
                    const {stdout, stderr} = await Shell.spawn([this.argv.containerExecutable, "logs", serviceContainerId]);
                    await fs.ensureFile(serviceContainerLogFile);
                    await fs.promises.writeFile(serviceContainerLogFile, `### stdout ###\n${stdout}\n### stderr ###\n${stderr}\n`);
                }),
            );
        }

        await this.execPreScripts(expanded);
        if (this._prescriptsExitCode == null) throw new Error("this._prescriptsExitCode must be defined!");

        await this.execAfterScripts(expanded);

        this._running = false;
        this._endTime = this._endTime ?? process.hrtime(this._startTime);
        this.printFinishedString();

        await this.copyCacheOut(this.writeStreams, expanded);
        await this.copyArtifactsOut(this.writeStreams, expanded);

        if (this.jobData["coverage"]) {
            const content = await fs.readFile(`${argv.cwd}/${argv.stateDir}/output/${safeJobName}.log`, "utf8");
            const regex = RE2JS.compile(this.jobData["coverage"].replace(/^\//, "").replace(/\/$/, ""), RE2JS.MULTILINE);
            const lastMatch = Array.from(matchAllRE2JS(content, regex)).at(-1);
            this._coveragePercent = /\d+(?:\.\d+)?/.exec(lastMatch?.[1] ?? lastMatch?.[0] ?? "")?.[0] ?? "0";
        }
    }

    private _cleanupPromise: Promise<void> | null = null;

    async cleanupResources () {
        clearTimeout(this._longRunningSilentTimeout);

        if (!this.argv.cleanup) return;

        this._cleanupPromise ??= this._doCleanupResources();
        await this._cleanupPromise;
    }

    private async _doCleanupResources () {
        if (this._containersToClean.length > 0) {
            try {
                await Shell.spawn([this.argv.containerExecutable, "rm", "-vf", ...this._containersToClean]);
            } catch (e) {
                assert.ok(e instanceof Error, "e is not instanceof Error");
            }
        }

        if (this._serviceNetworkId) {
            try {
                await Shell.spawn([this.argv.containerExecutable, "network", "rm", (this._serviceNetworkId)]);
            } catch (e) {
                assert.ok(e instanceof Error, "e is not instanceof Error");
            }
        }

        if (this._containerVolumeNames.length > 0) {
            try {
                await Shell.spawn([this.argv.containerExecutable, "volume", "rm", ...this._containerVolumeNames]);
            } catch (e) {
                assert.ok(e instanceof Error, "e is not instanceof Error");
            }
        }

        const rmPromises = [];
        for (const file of this._filesToRm) {
            rmPromises.push(fs.rm(file, {recursive: true, force: true}));
        }
        await Promise.all(rmPromises);

        const fileVariablesDir = this.fileVariablesDir;
        try {
            await fs.rm(fileVariablesDir, {recursive: true, force: true});
        } catch (e) {
            assert.ok(e instanceof Error, "e is not instanceof Error");
        }
    }

    private generateInjectSSHAgentOptions () {
        if (!this.injectSSHAgent) {
            return "";
        }
        if (process.platform === "darwin" || (process.env.OSTYPE ?? "").startsWith("darwin")) {
            return "--env SSH_AUTH_SOCK=/run/host-services/ssh-auth.sock -v /run/host-services/ssh-auth.sock:/run/host-services/ssh-auth.sock";
        }
        return `--env SSH_AUTH_SOCK=${process.env.SSH_AUTH_SOCK} -v ${process.env.SSH_AUTH_SOCK}:${process.env.SSH_AUTH_SOCK}`;
    }

    private async generateScriptCommands (scripts: string[], powerShell = false) {
        const bodies = powerShell ? await insertPowerShellStatusChecks(this.argv.shell, scripts) : scripts;
        let cmd = "";
        scripts.forEach((script, index) => {
            const split = script.split(/\r?\n/);
            const multilineText = split.length > 1 ? " # collapsed multi-line command" : "";
            let text: string;
            if (powerShell) {
                text = split[0]
                    ?.replaceAll("`", "``")
                    .replaceAll("\"", "`\"")
                    .replaceAll("$", "`$") ?? "";
            } else {
                text = split[0]
                    ?.replaceAll("\\", String.raw`\\`)
                    .replaceAll("\"", String.raw`\"`)
                    .replaceAll("$", String.raw`\$`) ?? "";
            }
            if (this.interactive) {
                cmd += chalk`echo "{green $ ${text}${multilineText}}"\n`;
            } else {
                // Print command echo'ed with $GCL_SHELL_PROMPT_PLACEHOLDER
                cmd += `echo "${GCL_SHELL_PROMPT_PLACEHOLDER} ${text}${multilineText}"\n`;
            }
            cmd += `${bodies[index]}\n`;
        });
        return cmd;
    }

    private async mountCacheCmd (writeStreams: WriteStreams, expanded: {[key: string]: string}) {
        if (this.imageName(expanded) && !this.argv.mountCache) return [];

        const cmd: string[] = [];
        const uniqueCacheNames = await Promise.all(this.cache.map((_, index) => this.getUniqueCacheName(this.argv.cwd, expanded, index)));
        for (const [index, c] of this.cache.entries()) {
            const uniqueCacheName = uniqueCacheNames[index];
            c.paths.forEach((p) => {
                const cachePath = expandText(p, expanded);
                writeStreams.stdout(chalk`${this.formattedJobName} {magentaBright mounting cache} for path ${cachePath}\n`);
                const cacheMount = safeDockerString(`gcl-${expanded.CI_PROJECT_PATH_SLUG}-${uniqueCacheName}`);
                cmd.push("-v", `${cacheMount}:${this.ciProjectDir}/${cachePath}`);
            });
        }
        return cmd;
    }

    private async execPreScripts (expanded: {[key: string]: string}): Promise<void> {
        const prescripts = this.beforeScripts.concat(this.scripts);
        expanded["CI_JOB_STATUS"] = "running";

        this._prescriptsExitCode = await this.execScripts(prescripts, expanded, "");
        expanded["CI_JOB_STATUS"] = this._prescriptsExitCode === 0 ? "success" : "failed";

        this.printExitedString(this._prescriptsExitCode);
    }

    private async execAfterScripts (expanded: {[key: string]: string}): Promise<void> {
        const message = "Running after script...";
        this._afterScriptsExitCode = await this.execScripts(this.afterScripts, expanded, message);

        this.printAfterScriptExitedString(this._afterScriptsExitCode);
    }

    private async execScripts (scripts: string[], expanded: {[key: string]: string}, message: string): Promise<number> {
        const cwd = this.argv.cwd;
        const stateDir = this.argv.stateDir;
        const safeJobName = this.safeJobName;
        const outputFilesPath = `${cwd}/${stateDir}/output/${safeJobName}.log`;
        const buildVolumeName = this.buildVolumeName;
        const tmpVolumeName = this.tmpVolumeName;
        const imageName = this.imageName(expanded);
        const writeStreams = this.writeStreams;

        if (scripts.length === 0 || scripts[0] == null) return 0;

        if (message.length > 0) writeStreams.stdout(chalk`${this.formattedJobName} {magentaBright ${message}}\n`);

        await fs.remove(`${cwd}/${stateDir}/artifacts/${safeJobName}`);

        // Copy git tracked files to build folder if shell isolation enabled.
        if (!imageName && this.argv.shellIsolation) {
            await rsyncTrackedFiles(cwd, stateDir, path.resolve(cwd, this.argv.ignoresFile), safeJobName);
        }

        if (this.interactive) {
            const usePowerShell = this.argv.isPowerShell;
            let iCmd = usePowerShell ? "$ErrorActionPreference = \"Stop\"\n" : "set -eo pipefail\n";
            iCmd += await this.generateScriptCommands(scripts, usePowerShell);

            if (usePowerShell) {
                const interactiveScriptFile = `${cwd}/${stateDir}/scripts/${safeJobName}_${this.jobId}_interactive.ps1`;
                const content = this.argv.shell === "powershell" ? `\ufeff${iCmd}` : iCmd;
                await fs.outputFile(interactiveScriptFile, content, "utf-8");
                this._filesToRm.push(interactiveScriptFile);

                const interactiveCp = execa(this.argv.shell, [
                    "-NoProfile", "-NoLogo", "-ExecutionPolicy", "Bypass",
                    "-File", interactiveScriptFile,
                ], {
                    cwd,
                    stdio: ["inherit", "inherit", "inherit"],
                    env: {...process.env, ...expanded},
                    reject: false,
                });
                const interactiveChildProcess = interactiveCp.nodeChildProcess;
                return new Promise<number>((resolve, reject) => {
                    interactiveChildProcess.on("exit", (code) => resolve(code ?? 0));
                    interactiveChildProcess.on("error", (err) => reject(err));
                });
            }

            const interactiveCp = execa(iCmd, {
                cwd,
                shell: "bash",
                stdio: ["inherit", "inherit", "inherit"],
                env: {...process.env, ...expanded},
                reject: false,
            });
            const interactiveChildProcess = interactiveCp.nodeChildProcess;
            return new Promise<number>((resolve, reject) => {
                interactiveChildProcess.on("exit", (code) => { resolve(code ?? 0); });
                interactiveChildProcess.on("error", (err) => { reject(err); });
            });
        }

        if (this.argv.registry) {
            expanded["CI_REGISTRY_USER"] = expanded["CI_REGISTRY_USER"] ?? `${gclRegistryPrefix}.user`;
            expanded["CI_REGISTRY_PASSWORD"] = expanded["CI_REGISTRY_PASSWORD"] ?? `${gclRegistryPrefix}.password`;
        }

        this.refreshLongRunningSilentTimeout(writeStreams);

        if (imageName && !this._containerId) {
            let dockerCmd = `${this.argv.containerExecutable} create --interactive ${this.generateInjectSSHAgentOptions()} `;
            if (this.argv.privileged) {
                dockerCmd += "--privileged ";
            }

            for (const device of this.argv.device) {
                dockerCmd += `--device ${device} `;
            }

            if (this.argv.ulimit !== null) {
                dockerCmd += `--ulimit nofile=${this.argv.ulimit} `;
            }

            if (this.argv.umask) {
                dockerCmd += "--user 0:0 ";
            }

            if (this.argv.userns != null) {
                dockerCmd += `--userns=${this.argv.userns} `;
            }

            if (this.argv.shmSize != null) {
                dockerCmd += `--shm-size=${this.argv.shmSize} `;
            }

            if (this.argv.containerMacAddress) {
                dockerCmd += `--mac-address "${this.argv.containerMacAddress}" `;
            }

            const imageUser = this.imageUser(expanded);
            if (imageUser) {
                dockerCmd += `--user ${imageUser} `;
            }

            const imagePlatform = this.imagePlatform(expanded);
            if (imagePlatform) {
                dockerCmd += `--platform ${imagePlatform} `;
            }

            if (this.argv.containerEmulate) {
                const runnerName: string = this.argv.containerEmulate;

                if (!GitlabRunnerPresetValues.includes(runnerName)) {
                    throw new Error("Invalid gitlab runner to emulate.");
                }

                const memoryConfig = GitlabRunnerMemoryPresetValue[runnerName];
                const cpuConfig = GitlabRunnerCPUsPresetValue[runnerName];

                dockerCmd += `--memory=${memoryConfig}m `;
                dockerCmd += `--kernel-memory=${memoryConfig}m `;
                dockerCmd += `--cpus=${cpuConfig} `;
            }

            if (this.gpus) {
                dockerCmd += `--gpus ${this.gpus} --ipc=host --ulimit memlock=-1 --ulimit stack=67108864 `;
            }

            // host and none networks have to be specified using --network, since they cannot be used with
            // `docker network connect`.
            for (const network of this.argv.network) {
                if (["host", "none"].includes(network)) {
                    dockerCmd += `--network ${network} `;
                }
            }
            // The default podman network mode is not `bridge`, which means a `podman network connect` call will fail
            // when connecting user defined networks. The workaround is to use a user defined network on container
            // creation.
            //
            // See https://github.com/containers/podman/issues/19577
            //
            // This should not clash with the `host` and `none` networks above, since service creation should have
            // failed when using `host` or `none` networks.
            if (this._serviceNetworkId) {
                // `build` alias: https://gitlab.com/gitlab-org/gitlab-runner/-/issues/27060
                dockerCmd += `--network ${this._serviceNetworkId} --network-alias build `;
            }

            if (this.argv.registry) {
                dockerCmd += `--network ${gclRegistryPrefix}.net `;
                dockerCmd += `--volume ${gclRegistryPrefix}.certs:/etc/containers/certs.d:ro `;
                dockerCmd += `--volume ${gclRegistryPrefix}.certs:/etc/docker/certs.d:ro `;
            }

            dockerCmd += `--volume ${buildVolumeName}:${this.ciProjectDir} `;
            dockerCmd += `--volume ${tmpVolumeName}:${this.fileVariablesDir} `;
            dockerCmd += `--workdir ${this.ciProjectDir} `;

            for (const volume of this.argv.volume) {
                const v = volume.startsWith("%gcl-cert%:") ? `${this.certVolumeName}${volume.slice("%gcl-cert%".length)}` : volume;
                dockerCmd += `--volume ${v} `;
            }

            for (const extraHost of this.argv.extraHost) {
                dockerCmd += `--add-host=${extraHost} `;
            }

            if (this.argv.seccomp) {
                dockerCmd += `--security-opt seccomp=${safeBashString(this.argv.seccomp)} `;
            }

            if (this.argv.caFile) {
                const caFilePath = path.isAbsolute(this.argv.caFile) ? this.argv.caFile : path.resolve(this.argv.cwd, this.argv.caFile);
                if (await fs.pathExists(caFilePath)) {
                    dockerCmd += `--volume ${caFilePath}:/etc/ssl/certs/ca-certificates.crt:ro `;
                    expanded["SSL_CERT_FILE"] = "/etc/ssl/certs/ca-certificates.crt";
                    expanded["SSL_CERT_DIR"] = "/etc/ssl/certs";
                } else {
                    writeStreams.stderr(chalk`{yellow WARNING: CA file not found: ${caFilePath}}\n`);
                }
            }

            for (const [key, val] of Object.entries(expanded)) {
                // Replacing `'` with `'\''` to correctly handle single quotes(if `val` contains `'`) in shell commands
                const escaped = val.replaceAll("'", String.raw`'\''`);
                dockerCmd += `  -e '${key}=${escaped}' \\\n`;
            }

            if (this.imageEntrypoint) {
                dockerCmd += `--entrypoint ${safeBashString(this.imageEntrypoint[0])} `;
            }

            dockerCmd += `${(await this.mountCacheCmd(writeStreams, expanded)).join(" ")} `;
            dockerCmd += `${imageName} `;

            if ((this.imageEntrypoint?.length ?? 0) > 1) {
                this.imageEntrypoint?.slice(1).forEach((e) => {
                    dockerCmd += `${safeBashString(e)} `;
                });
            }

            dockerCmd += "sh -c \"\n";
            dockerCmd += "if [ -x /usr/local/bin/bash ]; then\n";
            dockerCmd += "\texec /usr/local/bin/bash \n";
            dockerCmd += "elif [ -x /usr/bin/bash ]; then\n";
            dockerCmd += "\texec /usr/bin/bash \n";
            dockerCmd += "elif [ -x /bin/bash ]; then\n";
            dockerCmd += "\texec /bin/bash \n";
            dockerCmd += "elif [ -x /usr/local/bin/sh ]; then\n";
            dockerCmd += "\texec /usr/local/bin/sh \n";
            dockerCmd += "elif [ -x /usr/bin/sh ]; then\n";
            dockerCmd += "\texec /usr/bin/sh \n";
            dockerCmd += "elif [ -x /bin/sh ]; then\n";
            dockerCmd += "\texec /bin/sh \n";
            dockerCmd += "elif [ -x /busybox/sh ]; then\n";
            dockerCmd += "\texec /busybox/sh \n";
            dockerCmd += "else\n";
            dockerCmd += "\techo shell not found\n";
            dockerCmd += "\texit 1\n";
            dockerCmd += "fi\n\"";

            const {stdout: containerId} = await Shell.bash(dockerCmd, cwd);

            // Special network names that do not work with `docker network connect`
            const connectableNetworks = this.argv.network.filter((network) => !["host", "none"].includes(network));
            await Promise.all(connectableNetworks.map((network) => Shell.spawn([this.argv.containerExecutable, "network", "connect", network, (containerId)])));

            this._containerId = containerId;
            this._containersToClean.push(this._containerId);
        }

        await this.copyCacheIn(writeStreams, expanded);
        await this.copyArtifactsIn(writeStreams);

        const usePowerShell = !imageName && this.argv.isPowerShell;
        let cmd = "";
        if (usePowerShell) {
            cmd += "$ErrorActionPreference = \"Stop\"\n";
        } else {
            cmd += "set -eo pipefail\n";
            cmd += "exec 0< /dev/null\n";
        }

        if (!imageName && this.argv.shellIsolation) {
            if (usePowerShell) {
                cmd += `Set-Location -LiteralPath "${stateDir}/builds/${safeJobName}/"\n`;
            } else {
                cmd += `cd ${stateDir}/builds/${safeJobName}/\n`;
            }
        }

        if (imageName) {
            cmd += `cd ${this.ciProjectDir} \n`;

            if (expanded["CI_JOB_STATUS"] !== "running") {
                // Ensures the env `CI_JOB_STATUS` is passed to the after_script context
                cmd += `export CI_JOB_STATUS=${expanded["CI_JOB_STATUS"]}\n`;
            }
        }
        cmd += await this.generateScriptCommands(scripts, usePowerShell);

        cmd += usePowerShell ? "exit 0\n" : "exit\n";

        const scriptExt = usePowerShell ? ".ps1" : "";
        const jobScriptFile = `${cwd}/${stateDir}/scripts/${safeJobName}_${this.jobId}${scriptExt}`;
        const scriptContent = usePowerShell && this.argv.shell === "powershell" ? `\ufeff${cmd}` : cmd;
        await fs.outputFile(jobScriptFile, scriptContent, "utf-8");
        await fs.chmod(jobScriptFile, "0755");
        this._filesToRm.push(jobScriptFile);

        if (imageName) {
            await Shell.spawn([this.argv.containerExecutable, "cp", `${stateDir}/scripts/${safeJobName}_${this.jobId}`, `${this._containerId}:/gcl-cmd`], cwd);
        }

        const cp = imageName ?
            execa(`${this.argv.containerExecutable} start --attach -i ${this._containerId}`, {
                cwd,
                shell: "bash",
                env: process.env,
                reject: false,
            }) :
            usePowerShell ?
                execa(this.argv.shell, [
                    "-NoProfile", "-NoLogo", "-NonInteractive", "-ExecutionPolicy", "Bypass",
                    "-File", jobScriptFile,
                ], {
                    cwd,
                    env: expanded,
                    stdin: "ignore",
                    reject: false,
                }) :
                execa("bash", {
                    cwd,
                    shell: "bash",
                    env: expanded,
                    reject: false,
                });
        const childProcess = cp.nodeChildProcess;

        // eslint-disable-next-line no-control-regex
        const sectionRegex = /\u001B\[0Ksection_(start|end):(\d+):([^\s[]+)(?:\[[^\]]*\])?\r\u001B\[0K/;
        const sectionStartTimes = new Map<string, number>();

        const outFunc = (line: string, stream: (txt: string) => void, colorize: (str: string) => string) => {
            this.refreshLongRunningSilentTimeout(writeStreams);

            const m = sectionRegex.exec(line);
            let isSection = false;
            if (m) {
                isSection = true;
                if (m[1] === "start") {
                    sectionStartTimes.set(m[3], Date.now());
                    line = chalk`{cyanBright ${m[3]}_started}`;
                } else {
                    const elapsed = Date.now() - (sectionStartTimes.get(m[3]) ?? Date.now());
                    line = chalk`{cyanBright ${m[3]}} took {magenta ${elapsed}ms}`;
                    sectionStartTimes.delete(m[3]);
                }
            }

            stream(`${this.formattedJobName} `);
            if (line.startsWith(GCL_SHELL_PROMPT_PLACEHOLDER)) {
                // replace the GCL_SHELL_PROMPT_PLACEHOLDER with `$` and make the SHELL_PROMPT line green color
                line = line.slice(GCL_SHELL_PROMPT_PLACEHOLDER.length);
                line = chalk`{green $${line}}`;
            } else if (!isSection) {
                stream(`${colorize(">")} `);
            }
            stream(`${line}\n`);
            fs.appendFileSync(outputFilesPath, `${line}\n`);
        };

        const quiet = this.argv.quiet;

        return new Promise<number>((resolve, reject) => {
            if (!quiet) {
                onLines(cp.stdout, (e) => { outFunc(e, writeStreams.stdout.bind(writeStreams), (s) => chalk`{greenBright ${s}}`); });
                onLines(cp.stderr, (e) => { outFunc(e, writeStreams.stderr.bind(writeStreams), (s) => chalk`{redBright ${s}}`); });
            }
            // Wait for "close" rather than "exit" so all stdout/stderr data events
            // have flushed to the output log file before we resolve.
            childProcess.on("close", (code) => {
                clearTimeout(this._longRunningSilentTimeout);
                resolve(code ?? 0);},
            );
            childProcess.on("error", (err) => {
                clearTimeout(this._longRunningSilentTimeout);
                reject(err);
            });

            if (imageName) {
                cp.stdin?.end(". /gcl-cmd");
            } else if (!usePowerShell) {
                cp.stdin?.end(`./${stateDir}/scripts/${safeJobName}_${this.jobId}`);
            }
        });
    }

    private imageName (vars: {[key: string]: string} = {}): string | null {
        if (this.argv.forceShellExecutor) {
            return null;
        }
        const image = this.jobData["image"];
        if (!image) {
            if (this.argv.shellExecutorNoImage) {
                return null;
            }
            // https://docs.gitlab.com/ee/ci/runners/hosted_runners/linux.html#container-images
            return this.argv.defaultImage;

        }
        const expanded = expandVariables(vars);
        const imageName = expandText(image.name, expanded);
        return imageName.includes(":") ? imageName : `${imageName}:latest`;
    }

    private imageUser (vars: {[key: string]: string} = {}): string | null {
        const image = this.jobData["image"];
        if (!image) return null;
        if (!image["docker"]) return null;
        return expandText(image["docker"]["user"], vars);
    }

    private imagePlatform (vars: {[key: string]: string} = {}): string | null {
        const image = this.jobData["image"];
        if (!image) return null;
        if (!image["docker"]) return null;
        return expandText(image["docker"]["platform"], vars);
    }

    get imageEntrypoint (): string[] | null {
        const image = this.jobData["image"];

        if (!image?.entrypoint) {
            return null;
        }
        assert.ok(Array.isArray(image.entrypoint), "image:entrypoint must be an array");
        return image.entrypoint;
    }

    get gpus (): string | null {
        if (this.argv.gpus) {
            return this.argv.gpus;
        } else if ("tags" in this.jobData) {
            for (const tag of this.jobData["tags"]) {
                if (/^(.*-)?gpu(-.*)?$/.test(tag)) {
                    return "all";
                }
            }
        }
        return null;
    }

    private async validateCiDependencyProxyServerAuthentication (imageName: string) {
        const CI_DEPENDENCY_PROXY_SERVER = this._variables["CI_DEPENDENCY_PROXY_SERVER"];
        if (!imageName.startsWith(CI_DEPENDENCY_PROXY_SERVER)) {
            return;
        }
        try {
            await Shell.spawn([this.argv.containerExecutable, "login", CI_DEPENDENCY_PROXY_SERVER]);
        } catch (e: any) {
            const errMsg = `Please authenticate to the Dependency Proxy (${CI_DEPENDENCY_PROXY_SERVER}) https://docs.gitlab.com/ee/user/packages/dependency_proxy/#authenticate-with-the-dependency-proxy`;
            if (this.argv.containerExecutable === "docker") {
                assert.ok(!e.stderr.includes("Cannot perform an interactive login"), errMsg);
            } else if (this.argv.containerExecutable === "podman") {
                assert.ok(!e.stderr.includes("Username: Error: getting username and password: reading username: EOF"), errMsg);
            }
            throw e;
        }
    }

    private async pullImage (writeStreams: WriteStreams, imageToPull: string, imagePlatform: string | null = null) {
        const pullPolicy = this.argv.pullPolicy;
        const platformArgs = imagePlatform ? ["--platform", imagePlatform] : [];
        const platformSuffix = imagePlatform ? ` (${imagePlatform})` : "";
        const actualPull = async () => {
            await this.validateCiDependencyProxyServerAuthentication(imageToPull);
            const time = process.hrtime();
            await Shell.spawn([this.argv.containerExecutable, "pull", imageToPull, ...platformArgs]);
            const endTime = process.hrtime(time);
            writeStreams.stdout(chalk`${this.formattedJobName} {magentaBright pulled} ${imageToPull}${platformSuffix} in {magenta ${prettyHrtime(endTime)}}\n`);
            this.refreshLongRunningSilentTimeout(writeStreams);
        };

        if (pullPolicy === "always") {
            await actualPull();
            return;
        }
        // The `image inspect` cache check is platform-agnostic — a different-arch
        // variant of the same image name will satisfy it, causing the requested
        // platform to silently differ from what's actually on disk. Force a pull
        // when a specific platform was requested so the matching manifest is
        // guaranteed locally. Pulls are idempotent: if the variant is already
        // cached, `docker pull` short-circuits with "Image is up to date".
        if (imagePlatform) {
            await actualPull();
            return;
        }
        try {
            await Shell.spawn([this.argv.containerExecutable, "image", "inspect", imageToPull]);
        } catch {
            await actualPull();
        }
    }

    private async initProducerReportsDotenvVariables (writeStreams: WriteStreams, expanded: {[key: string]: string}) {
        const cwd = this.argv.cwd;
        const stateDir = this.argv.stateDir;
        const producers = this.producers;
        const producerReportsEnvs = await Promise.all((producers ?? []).map(async (producer) => {
            const producerDotenv = expandText(producer.dotenv, expanded);
            if (producerDotenv === null) return [];

            const safeProducerName = safeDockerString(producer.name);
            const dotenvFolder = `${cwd}/${stateDir}/artifacts/${safeProducerName}/.gitlab-ci-reports/dotenv/`;
            if (!await fs.pathExists(dotenvFolder)) {
                writeStreams.stderr(chalk`${this.formattedJobName} {yellow reports.dotenv produced by '${producer.name}' could not be found}\n`);
                return [];
            }

            const dotenvFiles = (await Shell.spawn(["find", ".", "-type", "f"], dotenvFolder)).stdout.split("\n").filter((dotenvFile) => dotenvFile !== "");
            return Promise.all(dotenvFiles.map(async (dotenvFile) => dotenv.parse(await fs.readFile(`${dotenvFolder}/${dotenvFile}`))));
        }));
        return Object.assign({}, ...producerReportsEnvs.flat());
    }

    private async copyCacheIn (writeStreams: WriteStreams, expanded: {[key: string]: string}) {
        if (this.argv.mountCache && this.imageName(expanded)) return;
        if ((!this.imageName(expanded) && !this.argv.shellIsolation) || this.cache.length === 0) return;

        const cwd = this.argv.cwd;
        const stateDir = this.argv.stateDir;

        await Promise.all(this.cache.map(async (c, index) => {
            if (!["pull", "pull-push"].includes(c.policy)) return;

            const time = process.hrtime();
            const cacheName = await this.getUniqueCacheName(cwd, expanded, index);
            const cacheFolder = `${cwd}/${stateDir}/cache/${cacheName}`;
            if (!await fs.pathExists(cacheFolder)) {
                return;
            }

            await Mutex.exclusive(cacheName, async () => {
                await this.copyIn(cacheFolder);
            });
            const endTime = process.hrtime(time);
            writeStreams.stdout(chalk`${this.formattedJobName} {magentaBright imported cache '${cacheName}'} in {magenta ${prettyHrtime(endTime)}}\n`);
        }));
    }

    private async copyArtifactsIn (writeStreams: WriteStreams) {
        if ((!this.imageName(this._variables) && !this.argv.shellIsolation) || (this.producers ?? []).length === 0) return;

        const cwd = this.argv.cwd;
        const stateDir = this.argv.stateDir;
        const time = process.hrtime();
        await Promise.all((this.producers ?? []).map(async (producer) => {
            const producerSafeName = safeDockerString(producer.name);
            const artifactFolder = `${cwd}/${stateDir}/artifacts/${producerSafeName}`;
            if (!await fs.pathExists(artifactFolder)) {
                await fs.mkdirp(artifactFolder);
            }

            const readdir = await fs.readdir(artifactFolder);
            if (readdir.length === 0) {
                writeStreams.stderr(chalk`${this.formattedJobName} {yellow artifacts from {blueBright ${producerSafeName}} was empty}\n`);
            }

            await this.copyIn(artifactFolder);
        }));
        const endTime = process.hrtime(time);
        writeStreams.stdout(chalk`${this.formattedJobName} {magentaBright imported artifacts} in {magenta ${prettyHrtime(endTime)}}\n`);
    }

    copyIn (source: string) {
        const safeJobName = this.safeJobName;
        if (!this.imageName(this._variables) && this.argv.shellIsolation) {
            const relativeSource = path.relative(this.argv.cwd, source).split(path.sep).join("/");
            return Shell.spawn(["rsync", "-a", `${relativeSource}/.`, `${this.argv.stateDir}/builds/${safeJobName}`], this.argv.cwd);
        }
        return Shell.spawn([this.argv.containerExecutable, "cp", `${source}/.`, `${this._containerId}:${this.ciProjectDir}`]);
    }

    private async copyCacheOut (writeStreams: WriteStreams, expanded: {[key: string]: string}) {
        if (this.argv.mountCache && this.imageName(expanded)) return;
        if ((!this.imageName(expanded) && !this.argv.shellIsolation) || this.cache.length === 0) return;

        const cwd = this.argv.cwd;
        const stateDir = this.argv.stateDir;
        const cachePath = this.imageName(expanded) ? "/cache" : "../../cache";

        const exportedCaches = [...this.cache.entries()].filter(([, c]) => ["push", "pull-push"].includes(c.policy) && (c.when !== "on_success" || this.jobStatus === "success") && (c.when !== "on_failure" || this.jobStatus !== "success"));
        await Promise.all(exportedCaches.map(async ([index, c]) => {
            const cacheName = await this.getUniqueCacheName(cwd, expanded, index);

            let paths = "";
            for (const cacheEntry of c.paths) {
                if (!isSubpath(cacheEntry, this.argv.cwd, this.argv.cwd)) continue;

                paths += " ./" + expandText(cacheEntry, expanded).replace(`${expanded.CI_PROJECT_DIR}/`, "");
            }

            const time = process.hrtime();
            let cmd = "shopt -s globstar nullglob dotglob\n";
            cmd += `mkdir -p ${safeBashString(cachePath + "/" + cacheName)}\n`;
            cmd += `rsync -Ra ${paths} ${safeBashString(cachePath + "/" + cacheName + "/.")} || true\n`;

            await Mutex.exclusive(cacheName, async () => {
                await this.copyOut(cmd, stateDir, "cache", []);
            });
            const endTime = process.hrtime(time);

            for (const __path of c.paths) {
                const _path = expandText(__path, expanded);
                if (!isSubpath(_path, this.argv.cwd, this.argv.cwd)) {
                    writeStreams.stdout(chalk`{yellow WARNING: processPath: artifact path is not a subpath of project directory: ${_path}}\n`);
                    continue;
                }

                let globPath = _path;
                if (isGlob(globPath) && !globPath.endsWith("*")) {
                    globPath = `${globPath}/**`;
                }

                let numOfFiles = globbySync(globPath, {
                    dot: true,
                    onlyFiles: false,
                    cwd: `${this.argv.cwd}/${stateDir}/cache/${cacheName}`,
                }).length;

                if (numOfFiles === 0) {
                    writeStreams.stdout(chalk`{yellow WARNING: ${globPath}: no matching files. Ensure that the artifact path is relative to the working directory}\n`);
                    continue;
                }

                if (!isGlob(globPath)) numOfFiles++; // add one because the pattern itself is a folder

                writeStreams.stdout(`${_path}: found ${numOfFiles} artifact files and directories\n`);
            }
            writeStreams.stdout(chalk`${this.formattedJobName} {magentaBright cache created in '${stateDir}/cache/${cacheName}'} in {magenta ${prettyHrtime(endTime)}}\n`);
        }));
    }

    private async copyArtifactsOut (writeStreams: WriteStreams, expanded: {[key: string]: string}) {
        if (!this.artifacts) return;

        const when = this.artifacts.when ?? "on_success";
        const copyArtifactsPaths = !(when === "on_success" && this.jobStatus !== "success") && !(when === "on_failure" && this.jobStatus === "success");
        const artifactsPaths = copyArtifactsPaths ? this.artifacts.paths ?? [] : [];

        const copyDotEnv = this.artifacts.reports?.dotenv != null;

        if (artifactsPaths.length === 0 && !copyDotEnv) return;

        const safeJobName = this.safeJobName;
        const cwd = this.argv.cwd;
        const stateDir = this.argv.stateDir;
        let artifactsPath: string;

        if (!this.argv.shellIsolation && !this.imageName(expanded)) {
            artifactsPath = `${stateDir}/artifacts`;
        } else if (this.imageName(expanded)) {
            artifactsPath = "/artifacts";
        } else {
            artifactsPath = "../../artifacts";
        }

        let endTime, time;
        let cpCmd = "shopt -s globstar nullglob dotglob\n";
        cpCmd += `mkdir -p ${artifactsPath}/${safeJobName}\n`;
        cpCmd += "_gcl_files_tmp=\\$(mktemp)\n";
        for (const artifactPath of artifactsPaths) {
            const expandedPath = expandText(artifactPath, expanded).replace(`${expanded.CI_PROJECT_DIR}/`, "");
            cpCmd += `for _gcl_f in ./${expandedPath}; do printf '%s\\n' "\\$_gcl_f"; done >> \\$_gcl_files_tmp\n`;
        }
        cpCmd += "rsync --exclude '.gitlab-ci-local/**' -rRa ";
        for (const artifactExcludePath of this.artifacts?.exclude ?? []) {
            const expandedPath = expandText(artifactExcludePath, expanded).replace(`${expanded.CI_PROJECT_DIR}/`, "");
            cpCmd += `--exclude '${expandedPath}' `;
        }
        cpCmd += `--files-from=\\$_gcl_files_tmp . ${artifactsPath}/${safeJobName}/. || true\n`;
        cpCmd += "rm -f \\$_gcl_files_tmp\n";
        const reportDotenv = expandText(this.artifacts.reports?.dotenv ?? null, expanded);
        const reportDotenvs: string[] | null = (typeof reportDotenv === "string") ? // normalize to string[] for easier handling
            [reportDotenv] :
            reportDotenv;
        if (reportDotenvs != null) {
            reportDotenvs.forEach((dotenvFile) => {
                cpCmd += `mkdir -p ${artifactsPath}/${safeJobName}/.gitlab-ci-reports/dotenv\n`;
                cpCmd += `if [ -f ${dotenvFile} ]; then\n`;
                cpCmd += `  rsync -Ra ./${dotenvFile} ${artifactsPath}/${safeJobName}/.gitlab-ci-reports/dotenv/.\n`;
                cpCmd += "fi\n";
            });
        }

        time = process.hrtime();
        const dockerCmdExtras = this.argv.mountCache ? await this.mountCacheCmd(writeStreams, expanded) : [];
        await this.copyOut(cpCmd, stateDir, "artifacts", dockerCmdExtras);
        endTime = process.hrtime(time);

        await Promise.all((reportDotenvs ?? []).map(async (dotenvFile) => {
            if (await fs.pathExists(`${cwd}/${stateDir}/artifacts/${safeJobName}/.gitlab-ci-reports/dotenv/${dotenvFile}`)) return;
            writeStreams.stderr(chalk`${this.formattedJobName} {yellow artifact reports dotenv '${dotenvFile}' could not be found}\n`);
        }));

        const readdir = await fs.readdir(`${cwd}/${stateDir}/artifacts/${safeJobName}`);
        if (readdir.length === 0) {
            writeStreams.stdout(chalk`${this.formattedJobName} {yellow !! no artifacts was copied !!}\n`);
        } else {
            writeStreams.stdout(chalk`${this.formattedJobName} {magentaBright exported artifacts} in {magenta ${prettyHrtime(endTime)}}\n`);
        }

        if (this.artifactsToSource && (this.argv.shellIsolation || this.imageName(expanded))) {
            time = process.hrtime();
            await Shell.spawn(["rsync", "--exclude=/.gitlab-ci-reports/", "-a", `${stateDir}/artifacts/${safeJobName}/.`, "."], cwd);
            if (reportDotenv != null) {
                await Shell.spawn(["rsync", "-a", `${stateDir}/artifacts/${safeJobName}/.gitlab-ci-reports/dotenv/.`, "."], cwd);
            }
            endTime = process.hrtime(time);
            writeStreams.stdout(chalk`${this.formattedJobName} {magentaBright copied artifacts to cwd} in {magenta ${prettyHrtime(endTime)}}\n`);
        }
    }

    private async copyOut (cmd: string, stateDir: string, type: "artifacts" | "cache", dockerCmdExtras: string[]) {
        const safeJobName = this.safeJobName;
        const buildVolumeName = this.buildVolumeName;
        const cwd = this.argv.cwd;
        const helperImageName = this.argv.helperImage;

        await fs.mkdirp(`${cwd}/${stateDir}/${type}`);

        if (this.imageName(this._variables)) {
            const cmdWithWritablePerms = `${cmd}\nchmod -R u+w /${type} 2>/dev/null || true`;
            // eslint-disable-next-line @stylistic/quotes
            const escapedCmd = cmdWithWritablePerms.replaceAll('"', String.raw`\"`);
            const {stdout: containerId} = await Shell.bash(`${this.argv.containerExecutable} create -i ${dockerCmdExtras.join(" ")} -v ${buildVolumeName}:${this.ciProjectDir} -w ${this.ciProjectDir} ${helperImageName} bash -c "${escapedCmd}"`, cwd);
            this._containersToClean.push(containerId);
            await Shell.spawn([this.argv.containerExecutable, "start", containerId, "--attach"]);
            await Shell.spawn([this.argv.containerExecutable, "cp", `${containerId}:/${type}/.`, `${stateDir}/${type}/.`], cwd);
        } else if (this.argv.shellIsolation) {
            await Shell.bash(`bash -eo pipefail -c "${cmd}"`, `${cwd}/${stateDir}/builds/${safeJobName}`);
        } else if (!this.argv.shellIsolation) {
            await Shell.bash(`bash -eo pipefail -c "${cmd}"`, cwd);
        }
    }

    private refreshLongRunningSilentTimeout (writeStreams: WriteStreams) {
        clearTimeout(this._longRunningSilentTimeout);
        this._longRunningSilentTimeout = setTimeout(() => {
            writeStreams.stdout(chalk`${this.formattedJobName} {grey > still running...}\n`);
            this.refreshLongRunningSilentTimeout(writeStreams);
        }, 10000);
    }

    private getFinishedString () {
        return chalk`${this.formattedJobName} {magentaBright finished} in {magenta ${this.prettyDuration}}`;
    }

    private printFinishedString () {
        if (this.jobStatus !== "success") return;
        this.writeStreams.stdout(`${this.getFinishedString()}\n`);
    }

    private printExitedString (code: number) {
        const writeStreams = this.writeStreams;
        const finishedStr = this.getFinishedString();

        // Won't print if jobStatus is "success" because that will be printed via the `printFinishedString()`
        if (this.jobStatus === "warning") {
            writeStreams.stderr(
                chalk`${finishedStr} {black.bgYellowBright  WARN ${code.toString()} }\n`,
            );
        } else if (this.jobStatus === "failed") {
            writeStreams.stderr(
                chalk`${finishedStr} {black.bgRed  FAIL ${code.toString()} }\n`,
            );
        }
    }

    private printAfterScriptExitedString (code: number) {
        const writeStreams = this.writeStreams;
        const finishedStr = this.getFinishedString();

        if (code !== 0) {
            writeStreams.stderr(
                chalk`${finishedStr} {black.bgYellowBright  WARN ${code.toString()} } after_script\n`,
            );
        }
    }

    private async createDockerNetwork (networkName: string) {
        const {stdout: networkId} = await Shell.spawn([this.argv.containerExecutable, "network", "create", (networkName)]);
        this._serviceNetworkId = networkId;
    }

    private async startService (writeStreams: WriteStreams, expanded: {[key: string]: string}, service: Service) {
        const cwd = this.argv.cwd;
        let dockerCmd = `${this.argv.containerExecutable} create --interactive `;
        this.refreshLongRunningSilentTimeout(writeStreams);

        if (this.argv.userns != null) {
            dockerCmd += `--userns=${this.argv.userns} `;
        }

        if (this.argv.privileged) {
            dockerCmd += "--privileged ";
        }

        for (const device of this.argv.device) {
            dockerCmd += `--device ${device} `;
        }

        if (this.argv.ulimit !== null) {
            dockerCmd += `--ulimit nofile=${this.argv.ulimit} `;
        }

        if (this.argv.shmSize != null) {
            dockerCmd += `--shm-size=${this.argv.shmSize} `;
        }

        if (this.gpus) {
            dockerCmd += `--gpus ${this.gpus} --ipc=host --ulimit memlock=-1 --ulimit stack=67108864 `;
        }

        for (const volume of this.argv.volume) {
            const v = volume.startsWith("%gcl-cert%:") ? `${this.certVolumeName}${volume.slice("%gcl-cert%".length)}` : volume;
            dockerCmd += `--volume ${v} `;
        }

        for (const extraHost of this.argv.extraHost) {
            dockerCmd += `--add-host=${extraHost} `;
        }

        if (this.argv.seccomp) {
            dockerCmd += `--security-opt seccomp=${safeBashString(this.argv.seccomp)} `;
        }
        if (this.argv.registry) {
            dockerCmd += `--volume ${gclRegistryPrefix}.certs:/etc/containers/certs.d:ro `;
            dockerCmd += `--volume ${gclRegistryPrefix}.certs:/etc/docker/certs.d:ro `;
        }

        if (this.argv.caFile) {
            const caFilePath = path.isAbsolute(this.argv.caFile) ? this.argv.caFile : path.resolve(this.argv.cwd, this.argv.caFile);
            if (await fs.pathExists(caFilePath)) {
                dockerCmd += `--volume ${caFilePath}:/etc/ssl/certs/ca-certificates.crt:ro `;
                expanded["SSL_CERT_FILE"] = "/etc/ssl/certs/ca-certificates.crt";
                expanded["SSL_CERT_DIR"] = "/etc/ssl/certs";
            }
        }

        const serviceName = service.name;
        const aliases = getAllServiceAliases(service);

        for (const [key, val] of Object.entries(expanded)) {
            // Replacing `'` with `'\''` to correctly handle single quotes(if `val` contains `'`) in shell commands
            const escaped = val.replaceAll("'", String.raw`'\''`);
            dockerCmd += `  -e '${key}=${escaped}' \\\n`;
        }

        const serviceEntrypoint = service.entrypoint;
        if (serviceEntrypoint) {
            dockerCmd += `--entrypoint ${safeBashString(serviceEntrypoint[0])} `;
        }
        dockerCmd += `--volume ${this.buildVolumeName}:${this.ciProjectDir} `;
        dockerCmd += `--volume ${this.tmpVolumeName}:${this.fileVariablesDir} `;

        // The default podman network mode is not `bridge`, which means a `podman network connect` call will fail
        // when connecting user defined networks. The workaround is to use a user defined network on container
        // creation.
        //
        // See https://github.com/containers/podman/issues/19577
        dockerCmd += `--network ${this._serviceNetworkId} `;
        for (const alias of aliases) {
            dockerCmd += `--network-alias ${alias} `;
        }

        dockerCmd += `${serviceName} `;

        if ((serviceEntrypoint?.length ?? 0) > 1) {
            serviceEntrypoint?.slice(1).forEach((e) => {
                dockerCmd += `${safeBashString(e)} `;
            });
        }
        for (const e of service.command ?? []) {
            dockerCmd += `${safeBashString(e)} `;
        }

        const time = process.hrtime();

        const {stdout: containerId} = await Shell.bash(dockerCmd, cwd);
        this._containersToClean.push(containerId);

        await Promise.all(this.argv.network.map((network) => Shell.spawn([this.argv.containerExecutable, "network", "connect", network, (containerId)])));

        if (this.argv.registry) {
            await Shell.spawn([this.argv.containerExecutable, "network", "connect", `${gclRegistryPrefix}.net`, (containerId)]);
        }

        await Shell.spawn([this.argv.containerExecutable, "start", (containerId)]);

        const endTime = process.hrtime(time);
        writeStreams.stdout(chalk`${this.formattedJobName} {magentaBright started service image: ${serviceName} with aliases: ${Array.from(aliases).join(", ")}} in {magenta ${prettyHrtime(endTime)}}\n`);

        return containerId;
    }

    private async serviceHealthCheck (writeStreams: WriteStreams, service: Service, serviceIndex: number, serviceContainerLogFile: string) {
        const serviceAlias = getServiceAlias(service);
        const serviceName = service.name;
        const waitImageName = this.argv.waitImage;
        const waitForServicesTimeout = this.argv.waitForServicesTimeout;

        const {stdout} = await Shell.spawn([this.argv.containerExecutable, "image", "inspect", serviceName]);
        const imageInspect = JSON.parse(stdout);

        if ((imageInspect[0]?.Config?.ExposedPorts ?? null) === null) {
            writeStreams.stderr(chalk`${this.formattedJobName} {yellow Could not find exposed tcp ports ${serviceName}}\n`);
            return;
        }

        const time = process.hrtime();
        try {
            // Iterate over each port defined in the image, and try to connect to the alias
            await Promise.any(Object.keys(imageInspect[0].Config.ExposedPorts)
                .filter((port) => port.endsWith("/tcp"))
                .map((port) => {
                    const portNum = Number.parseInt(port.replace("/tcp", ""), 10);
                    const containerName = `gcl-wait-for-it-${this.jobId}-${serviceIndex}-${portNum}`;
                    const spawnCmd = [this.argv.containerExecutable, "run", "--rm", `--name=${containerName}`, "--network", `${this._serviceNetworkId}`, (waitImageName), `${serviceAlias}:${portNum}`, "-t", `${waitForServicesTimeout}`];
                    this._containersToClean.push(containerName);
                    return Shell.spawn(spawnCmd);
                }));
            const endTime = process.hrtime(time);
            writeStreams.stdout(chalk`${this.formattedJobName} {greenBright service image: ${serviceName} healthcheck passed in {green ${prettyHrtime(endTime)}}}\n`);
        } catch (e: any) {
            if (!(e instanceof AggregateError)) throw e;
            e.errors.forEach((singleError: Error) => {
                writeStreams.stdout(chalk`${this.formattedJobName} {redBright service image: ${serviceName} healthcheck failed}\n`);
                singleError.message.split(/\r?\n/g).forEach((line: string) => {
                    writeStreams.stdout(chalk`${this.formattedJobName} {redBright   ${line}}\n`);
                });
                writeStreams.stdout(chalk`${this.formattedJobName} {redBright also see (${serviceContainerLogFile})}\n`);
            });
        } finally {
            // Kill all wait-for-it containers, when one have been successful
            await Promise.allSettled(Object.keys(imageInspect[0].Config.ExposedPorts)
                .filter((port) => port.endsWith("/tcp"))
                .map((port) => {
                    const portNum = Number.parseInt(port.replace("/tcp", ""), 10);
                    return Shell.spawn([this.argv.containerExecutable, "rm", "-vf", `gcl-wait-for-it-${this.jobId}-${serviceIndex}-${portNum}`]);
                }));
        }
    }

    private async fetchTriggerInclude () {
        const {cwd, stateDir} = this.argv;

        fs.mkdirpSync(`${cwd}/${stateDir}/includes/triggers`);

        const includeContents = await Promise.all((this.jobData.trigger?.include ?? []).map(async (include: any) => {
            if (include["local"]) {
                const expandedInclude = expandText(include["local"], this._variables);
                validateIncludeLocal(expandedInclude);
                const files = await resolveIncludeLocal(expandedInclude, cwd);
                if (files.length === 0) {
                    throw new AssertionError({message: `Local include file \`${include["local"]}\` specified in \`.${this.name}\` cannot be found!`});
                }

                return Promise.all(files.map((file) => Parser.loadYaml(file, {skipInputValidation: this.argv.skipInputValidation}, true, this.writeStreams)));
            } else if (include["artifact"]) {
                return [await Parser.loadYaml(`${cwd}/${stateDir}/artifacts/${include["job"]}/${include["artifact"]}`, {skipInputValidation: this.argv.skipInputValidation}, true, this.writeStreams)];
            } else if (include["project"]) {
                this.writeStreams.memoStdout(chalk`{bgYellowBright  WARN } \`{blueBright ${this.name}.trigger.include.*.project}\` will be no-op. It is currently not implemented\n`);

            } else if (include["template"]) {
                this.writeStreams.memoStdout(chalk`{bgYellowBright  WARN } \`{blueBright ${this.name}.trigger.include.*.template}\` will be no-op. It is currently not implemented\n`);
            }
            return [];
        }));
        const contents = Object.assign({}, ...includeContents.flat());
        const target = `${cwd}/${stateDir}/includes/triggers/${this.name}.yml`;
        fs.writeFileSync(target, yaml.dump(contents));
    }
}

export async function cleanupJobResources (jobs?: Iterable<Job>) {
    if (!jobs) return;
    const promises = [];
    for (const job of jobs) {
        promises.push(job.cleanupResources());
    }
    await Promise.all(promises);
}

export function forEachRealJob (gitlabData: any, callback: (jobName: string, jobData: any) => void) {
    for (const [jobName, jobData] of Object.entries<any>(gitlabData)) {
        if (Job.illegalJobNames.has(jobName) || jobName[0].startsWith(".")) {
            continue;
        }
        callback(jobName, jobData);
    }
}

// gcl-${safeJobName}-${jobId}-build → wrapper is 17 chars (jobId max 6 digits)
export const MAX_FILENAME_LENGTH = 255 - 17; // NAME_MAX (bytes) - wrapper

export function safeDockerString (jobName: string) {
    // INVARIANT: \w without /u is ASCII-only ([A-Za-z0-9_]), so `encoded` is pure ASCII
    // and .length === byte length. NAME_MAX is a byte limit — adding /u would break this.
    // We hash `jobName` (not `encoded`) because base64url encoding isn't injective.
    const encoded = jobName.replaceAll(/[^\w-]+/g, (match) => {
        return Buffer.from(match).toString("base64url");
    });
    const unambiguous = encoded === jobName ? encoded : `${encoded}.${crypto.createHash("sha256").update(jobName).digest("hex").slice(0, 8)}`;
    if (unambiguous.length <= MAX_FILENAME_LENGTH) {
        return unambiguous;
    }
    const hash = crypto.createHash("sha256").update(jobName).digest("hex").slice(0, 16);
    const prefix = encoded.slice(0, MAX_FILENAME_LENGTH - 1 - hash.length);
    return `${prefix}.${hash}`;
}

export function isSubpath (lhs: string, rhs: string, cwd: string = process.cwd()) {
    const absLhs = path.isAbsolute(lhs) ? lhs : path.resolve(cwd, lhs);
    const absRhs = path.isAbsolute(rhs) ? rhs : path.resolve(cwd, rhs);

    const relative = path.relative(absRhs, absLhs);
    return !relative.startsWith("..");
}

export function getAllServiceAliases (service: Service): Set<string> {
    const aliases = new Set<string>();

    if (service.alias) {
        aliases.add(service.alias);
    }

    // Strip any port (:443), tag (:1.2.3), or digest (@sha256:...) suffix from each path segment
    const serviceNameWithoutVersionAndPort = service.name.replaceAll(/[:@][^/]*/g, "");
    aliases.add(serviceNameWithoutVersionAndPort.replaceAll("/", "-"));
    aliases.add(serviceNameWithoutVersionAndPort.replaceAll("/", "__"));

    return aliases;
}

export function getServiceAlias (service: Service): string {
    const aliases = getAllServiceAliases(service);

    // Return the first alias in the set
    return aliases.values().next().value!;
}
