import chalk from "chalk-template";
import path from "node:path";
import fs from "fs-extra";
import * as yaml from "js-yaml";
import {RE2JS} from "re2js";
import {Job, forEachRealJob} from "./job.js";
import * as DataExpander from "./data-expander.js";
import {deepMerge} from "./object.js";
import {expandVariables} from "./expand.js";
import {getRulesResult} from "./rules.js";
import {prettyHrtime} from "./pretty-hrtime.js";
import assert, {AssertionError} from "node:assert";
import {Validator} from "./validator.js";
import * as parallel from "./parallel.js";
import {GitData} from "./git-data.js";
import {ParserIncludes, getGlobalFileInputs} from "./parser-includes.js";
import {Producers} from "./producers.js";
import {VariablesFromFiles, findEnvMatchedVariables} from "./variables-from-files.js";
import {Argv} from "./argv.js";
import {WriteStreams} from "./write-streams.js";
import {init as initPredefinedVariables} from "./predefined-variables.js";

const MAX_FUNCTIONS = 3;
const INCLUDE_INPUTS_SUPPORTED_TYPES = ["string", "boolean", "number", "array"] as const;
export type InputType = typeof INCLUDE_INPUTS_SUPPORTED_TYPES[number];

export class Parser {

    private _stages: string[] = [];
    private _gitlabData: any;
    private _jobNamePad: number | null = null;

    readonly jobs: Job[];
    readonly argv: Argv;
    readonly writeStreams: WriteStreams;
    readonly pipelineIid: number;
    readonly expandVariables: boolean;

    private constructor (argv: Argv, writeStreams: WriteStreams, pipelineIid: number, jobs: Job[], shouldExpandVariables: boolean) {
        this.argv = argv;
        this.writeStreams = writeStreams;
        this.pipelineIid = pipelineIid;
        this.jobs = jobs;
        this.expandVariables = shouldExpandVariables;
    }

    get stages (): readonly string[] {
        return this._stages;
    }

    get gitlabData () {
        return this._gitlabData;
    }

    get jobNamePad (): number {
        return this._jobNamePad ?? 0;
    }

    static async create (argv: Argv, writeStreams: WriteStreams, pipelineIid: number, jobs: Job[], shouldExpandVariables: boolean = true) {
        const parser = new Parser(argv, writeStreams, pipelineIid, jobs, shouldExpandVariables);
        const time = process.hrtime();
        await parser.init();
        const warnings = Validator.run(parser.jobs, parser.stages);

        for (const job of parser.jobs) {
            if (job.artifacts === null) {
                job.deleteArtifacts();
            }
        }

        const parsingTime = process.hrtime(time);
        const pathToExpandedGitLabCi = path.join(argv.cwd, argv.stateDir, "expanded-gitlab-ci.yml");
        fs.mkdirpSync(path.join(argv.cwd, argv.stateDir));
        fs.writeFileSync(pathToExpandedGitLabCi, yaml.dump(parser.gitlabData));
        if (argv.childPipelineDepth === 0) writeStreams.stderr(chalk`{grey parsing and downloads finished in ${prettyHrtime(parsingTime)}.}\n`);

        for (const warning of warnings) {
            writeStreams.stderr(chalk`{yellow ${warning}}\n`);
        }

        // # Second layer of check for errors that are not caught in Validator.run
        if (parser.argv.jsonSchemaValidation) {
            const validationTime = process.hrtime();
            Validator.jsonSchemaValidation({
                pathToExpandedGitLabCi,
                gitLabCiConfig: parser.gitlabData,
                argv,
            });
            if (argv.childPipelineDepth === 0) writeStreams.stderr(chalk`{grey json schema validated in ${prettyHrtime(process.hrtime(validationTime))}}\n`);
        }
        return parser;
    }

    async init () {
        const argv = this.argv;
        const cwd = argv.cwd;
        const stateDir = argv.stateDir;
        const writeStreams = this.writeStreams;
        const file = argv.file;
        const pipelineIid = this.pipelineIid;
        const fetchIncludes = argv.fetchIncludes;
        const gitData = await GitData.init(cwd, writeStreams);
        const variablesFromFiles = await VariablesFromFiles.init(argv, writeStreams, gitData);
        const envMatchedVariables = findEnvMatchedVariables(variablesFromFiles);
        const predefinedVariables = initPredefinedVariables({gitData, argv, envMatchedVariables});
        const variables = {...predefinedVariables, ...envMatchedVariables, ...argv.variable};
        const expanded = expandVariables(variables);

        // Load inputs from file and merge with CLI inputs
        const inputs = await this.loadInputs(cwd, argv);

        // Build root-level inputs from global CLI + global file inputs
        const fileInputs = inputs._file ?? {};
        const rootInputs = {...getGlobalFileInputs(fileInputs), ...inputs._cliGlobal};

        let yamlDataList: any[] = [{stages: [".pre", "build", "test", "deploy", ".post"]}];
        const gitlabCiData = await Parser.loadYaml(`${cwd}/${file}`, {inputs: rootInputs, skipInputValidation: argv.skipInputValidation}, this.expandVariables, writeStreams);

        yamlDataList = yamlDataList.concat(await ParserIncludes.init(gitlabCiData, {argv, cwd, stateDir, writeStreams, gitData, fetchIncludes, variables: expanded, expandVariables: this.expandVariables, maximumIncludes: argv.maximumIncludes, inputs}));
        ParserIncludes.resetCount();

        const gitlabCiLocalData = await Parser.loadYaml(`${cwd}/.gitlab-ci-local.yml`, {skipInputValidation: argv.skipInputValidation}, this.expandVariables, writeStreams);
        yamlDataList = yamlDataList.concat(await ParserIncludes.init(gitlabCiLocalData, {argv, cwd, stateDir, writeStreams, gitData, fetchIncludes, variables: expanded, expandVariables: this.expandVariables, maximumIncludes: argv.maximumIncludes, inputs}));
        ParserIncludes.resetCount();

        const gitlabData: any = deepMerge({}, ...yamlDataList);

        // Expand various fields in gitlabData
        DataExpander.jobExtends(gitlabData);
        DataExpander.reference(gitlabData, gitlabData);
        DataExpander.flattenLists(gitlabData);
        DataExpander.transformDeprecatedGlobalDefaultSyntax(gitlabData);
        DataExpander.inheritDefault(gitlabData);
        DataExpander.normalize(gitlabData);

        // Evaluate workflow:rules and merge matched rule variables into global variables
        const workflowRules = gitlabData.workflow?.rules;
        if (workflowRules) {
            const globalVars = gitlabData.variables ?? {};
            const workflowVariables = {...predefinedVariables, ...globalVars, ...envMatchedVariables, ...argv.variable};
            const ruleResult = getRulesResult({argv, cwd, rules: workflowRules, variables: workflowVariables}, gitData, "on_success");
            if (ruleResult.variables) {
                const normalizedRuleVars: {[key: string]: string} = {};
                for (const [key, value] of Object.entries(ruleResult.variables)) {
                    normalizedRuleVars[key] = DataExpander.normalizeVariables(value);
                }
                gitlabData.variables = {...globalVars, ...normalizedRuleVars};
            }
        }

        assert.ok(Array.isArray(gitlabData.stages), chalk`{yellow stages:} must be an array`);
        if (!gitlabData.stages.includes(".pre")) {
            gitlabData.stages.unshift(".pre");
        }
        if (!gitlabData.stages.includes(".post")) {
            gitlabData.stages.push(".post");
        }
        this._stages = gitlabData.stages;

        // Check job variables for invalid hash of key value pairs, and cast numbers to strings
        forEachRealJob(gitlabData, (jobName, jobData) => {
            assert.ok(jobData.when !== "never",
                chalk`This GitLab CI configuration is invalid: jobs:${jobName} when:never can only be used in a rules section or workflow:rules`,
            );
            for (const [key, value] of Object.entries(jobData.variables ?? {})) {
                jobData.variables[key] = DataExpander.normalizeVariables(value);
            }

            for (let i = 0; i < (jobData.services ?? []).length; i++) {
                const service = jobData.services[i];
                for (const [key, value] of Object.entries(service.variables ?? {})) {
                    assert.ok(
                        typeof value === "string" || typeof value === "number" || typeof value === "boolean",
                        chalk`{blueBright ${jobName}.services[${i}]} has invalid variables hash of key value pairs. ${key}=${value}`,
                    );
                    jobData.services[i].variables[key] = String(value);
                }
            }
        });

        this._gitlabData = gitlabData;

        // Generate jobs and put them into stages
        forEachRealJob(gitlabData, (jobName, jobData) => {
            assert.ok(gitData != null, "gitData must be set");
            assert.ok(variablesFromFiles != null, "homeVariables must be set");

            let nodeIndex = 1;
            const parallelMatrixVariablesList = parallel.matrixVariablesList(jobData, jobName);
            for (const parallelMatrixVariables of parallelMatrixVariablesList) {
                let matrixJobName = jobName;
                if (parallelMatrixVariables) {
                    matrixJobName = `${jobName}: [${Object.values(parallelMatrixVariables ?? []).join(", ")}]`;
                } else if (parallel.isPlainParallel(jobData)) {
                    matrixJobName = `${jobName}: [${nodeIndex}/${parallelMatrixVariablesList.length}]`;
                }

                // Resolve `$[[ matrix.X ]]` expressions in needs.parallel.matrix per-permutation
                // (https://docs.gitlab.com/ci/yaml/matrix_expressions/). Each consumer permutation
                // gets its own substituted needs so producers can be matched 1:1.
                let permutationJobData = jobData;
                if (jobData.needs && parallel.needsContainMatrixExpressions(jobData.needs) && !parallelMatrixVariables) {
                    throw new AssertionError({message: chalk`{blueBright ${matrixJobName}} uses $[[ matrix.X ]] expressions in needs.parallel.matrix but is not parallelized with parallel:matrix`});
                }
                if (parallelMatrixVariables && jobData.needs?.some((n: any) => n.parallel?.matrix)) {
                    const resolvedNeeds = parallel.resolveNeedsMatrixExpressions(jobData.needs, parallelMatrixVariables, matrixJobName);
                    permutationJobData = {...jobData, needs: resolvedNeeds};
                }

                // Like in GitLab, a job can redefine one permutation of a matrix by using its name
                const sameNameIndex = this.jobs.findIndex(j => j.name === matrixJobName);
                const redefinesMatrixJob = sameNameIndex !== -1 && !parallelMatrixVariables;

                const job = new Job({
                    argv,
                    writeStreams,
                    data: permutationJobData,
                    name: matrixJobName,
                    baseName: redefinesMatrixJob ? this.jobs[sameNameIndex].baseName : jobName,
                    globalVariables: gitlabData.variables,
                    pipelineIid: pipelineIid,
                    predefinedVariables: {...predefinedVariables}, // NOTE: pass by value because predefinedVariables is mutated in the constructor
                    gitData,
                    variablesFromFiles,
                    matrixVariables: parallelMatrixVariables,
                    nodeIndex: (jobData.parallel == null) ? null : nodeIndex,
                    nodesTotal: parallelMatrixVariablesList.length,
                    expandVariables: this.expandVariables,
                });
                const foundStage = this.stages.includes(job.stage);
                assert.ok(foundStage, chalk`{yellow stage:${job.stage}} not found for {blueBright ${job.name}}`);
                if (sameNameIndex === -1) {
                    this.jobs.push(job);
                } else {
                    this.jobs[sameNameIndex] = job;
                }
                nodeIndex++;
            }
        });

        // Add some padding so that job logs are nicely aligned
        // allow users to override this in case they have really long job name (see #840)
        if (this.argv.maxJobNamePadding !== null && this.argv.maxJobNamePadding <= 0) {
            this._jobNamePad = 0;
        } else {
            const jobs = this.argv.job.length === 0 ? this.jobs : this.argv.job;
            jobs.forEach((job) => {
                let jobNeedsLength: number[] = [];

                if (this.argv.needs && this.argv.job.length > 0) {
                    const found = this.jobs.find(j => j.baseName === job);
                    if (found?.needs) {
                        jobNeedsLength = found.needs.map(f => f.job.length);
                    }
                }
                const jobLength = typeof job === "string" ? job.length : job.name.length;
                this._jobNamePad = Math.max(jobLength, this._jobNamePad ?? 0, ...jobNeedsLength);
            });
            if (this.argv.maxJobNamePadding !== null) {
                this._jobNamePad = Math.min(this.argv.maxJobNamePadding ?? 0, this._jobNamePad ?? 0);
            }
        }

        // Set jobNamePad on all jobs
        this.jobs.forEach((job) => {
            job.jobNamePad = this.jobNamePad;
        });

        // Generate producers for each job
        this.jobs.forEach((job) => {
            job.producers = Producers.init(this.jobs, this.stages, job);
        });
    }

    private async loadInputs (cwd: string, argv: Argv): Promise<{[key: string]: any}> {
        const inputsFile = argv.inputsFile;
        const inputsFilePath = path.isAbsolute(inputsFile) ? inputsFile : `${cwd}/${inputsFile}`;
        let fileInputs: {[key: string]: any} = {};

        if (fs.existsSync(inputsFilePath)) {
            const content = await fs.readFile(inputsFilePath, "utf8");
            try {
                fileInputs = yaml.load(content) as {[key: string]: any} ?? {};
            } catch (e: any) {
                throw new Error(`Failed to parse inputs file ${inputsFilePath}: ${e.message}`, {cause: e});
            }
        }

        const cliInput = argv.input;
        return {_file: fileInputs, _cliGlobal: cliInput._global, _cliComponents: cliInput._components};
    }

    static async loadYaml (filePath: string, ctx: any = {}, shouldExpandVariables: boolean = true, writeStreams?: WriteStreams): Promise<any> {
        const ymlPath = filePath;
        if (!fs.existsSync(ymlPath)) {
            return {};
        }

        const fileContent = await fs.readFile(filePath, "utf8");
        const fileSplit = fileContent.split(/\r?\n/g);
        const fileSplitClone = fileSplit.slice();

        let interactiveMatch = null;
        let descriptionMatch = null;
        let injectSSHAgent = null;
        let noArtifactsToSourceMatch = null;
        let index = 0;
        if (shouldExpandVariables) {
            for (const line of fileSplit) {
                if (/^\s*#/.test(line)) {
                    interactiveMatch = interactiveMatch ?? /#\s?@\s?[Ii]nteractive/.exec(line);
                    injectSSHAgent = injectSSHAgent ?? /#\s?@\s?[Ii]njectSSHAgent/.exec(line);
                    noArtifactsToSourceMatch = noArtifactsToSourceMatch ?? /#\s?@\s?NoArtifactsToSource/i.exec(line);
                    descriptionMatch = descriptionMatch ?? /#\s?@\s?[Dd]escription (?<description>.*)/.exec(line);
                    index++;
                    continue;
                }

                const jobMatch = /^[^\s#].*:/.exec(line);
                if (jobMatch && (interactiveMatch || descriptionMatch || injectSSHAgent || noArtifactsToSourceMatch)) {
                    if (interactiveMatch) {
                        fileSplitClone.splice(index + 1, 0, "  gclInteractive: true");
                        index++;
                    }
                    if (injectSSHAgent) {
                        fileSplitClone.splice(index + 1, 0, "  gclInjectSSHAgent: true");
                        index++;
                    }
                    if (noArtifactsToSourceMatch) {
                        fileSplitClone.splice(index + 1, 0, "  gclArtifactsToSource: false");
                        index++;
                    }
                    if (descriptionMatch) {
                        fileSplitClone.splice(index + 1, 0, `  gclDescription: ${JSON.stringify(descriptionMatch?.groups?.description ?? "")}`);
                        index++;
                    }
                    interactiveMatch = null;
                    descriptionMatch = null;
                    injectSSHAgent = null;
                    noArtifactsToSourceMatch = null;
                }
                index++;
            }
        }

        const referenceType = yaml.defineSequenceTag<unknown[], {referenceData: unknown[]}>("!reference", {
            create: () => [],
            addItem: (carrier, item) => {
                carrier.push(item);
            },
            finalize: (carrier) => ({referenceData: carrier}),
            identify: () => false,
        });
        const schema = yaml.CORE_SCHEMA.withTags(yaml.mergeTag, yaml.timestampTag, yaml.binaryTag, yaml.omapTag, yaml.pairsTag, yaml.setTag, referenceType);
        let fileData;

        try {
            fileData = yaml.loadAll(fileSplitClone.join("\n"), {schema}) as any[];
        } catch (e: any) {
            if (e instanceof yaml.YAMLException && e.reason === "duplicated mapping key") {
                writeStreams?.stderr(chalk`{black.bgYellowBright  WARN } duplicated mapping key detected! Values will be overwritten!\n`);
                fileData = yaml.loadAll(fileSplitClone.join("\n"), {schema, json: true}) as any[];
            } else {
                throw e;
            }
        }

        if (fileData.length <= 1) return fileData[0];

        if (isGitlabSpecFile(fileData[0])) {
            const inputsSpecification: any = fileData[0];
            const uninterpolatedConfigurations: any = fileData[1];
            const interpolatedConfigurations = JSON.stringify(uninterpolatedConfigurations)
                .replaceAll(
                    /(?<firstChar>.)?(?<secondChar>.)?\$\[\[\s*inputs.(?<interpolationAccess>[^\s.|[\]](?:[^\]]|\](?!\]))*)\]\](?<lastChar>[^$])?/g
                    , (_: string, firstChar: string, secondChar: string, interpolationAccess: string, lastChar: string) => {
                        const configFilePath = path.relative(process.cwd(), filePath);
                        const interpolationKey = /^[^\s.|[\]]+/.exec(interpolationAccess)![0];
                        const context = {
                            interpolationKey,
                            interpolationFunctions: interpolationAccess.slice(interpolationKey.length).trim().replace(/^\|/, "").trim(),
                            inputsSpecification,
                            configFilePath,
                            writeStreams,
                            ...ctx,
                        };
                        firstChar ??= "";
                        secondChar ??= "";
                        lastChar ??= "";

                        const {inputValue, inputType} = parseIncludeInputs(context);
                        const firstTwoChar = firstChar + secondChar;
                        switch (inputType) {
                            case "array":
                                if ((secondChar === "\"" && lastChar === "\"") && firstChar !== "\\") {
                                    return firstChar + JSON.stringify(inputValue);
                                }

                                // NOTE: This behaves slightly differently from gitlab.com. I can't come up with practical use case so i don't think it's worth the effort to mimic this
                                return firstTwoChar + JSON.stringify(JSON.stringify(inputValue)).slice(1, -1) + lastChar;
                            case "string":
                                return firstTwoChar +
                                    JSON.stringify(inputValue) // ensure a valid json string
                                        .slice(1, -1) + // remove the surrounding "
                                    lastChar;

                            case "number":
                            case "boolean":
                                if ((secondChar === "\"" && lastChar === "\"") && firstChar !== "\\") {
                                    return firstChar + inputValue;
                                }
                                return firstTwoChar + inputValue + lastChar;

                            default:
                                throw new Error(`Unhandled case ${String(inputType satisfies never)}`);
                        }
                    })
                .replaceAll( // https://docs.gitlab.com/ci/components/#use-component-context-in-components
                    /\$\[\[\s*component\.(?<interpolationKey>name|reference|version|sha)\s*\]\]/g // regexr.com/8lotc
                    , (_: string, interpolationKey: string) => {
                        return getComponentValue(filePath, ctx, interpolationKey) ?? _;
                    });
            return JSON.parse(interpolatedConfigurations);
        }
        return fileData[0];
    }
}

function isGitlabSpecFile (fileData: any) {
    return "spec" in fileData;
}

function getComponentValue (filePath: string, ctx: any, interpolationKey: string) {
    const {component} = ctx;
    assert.ok(component !== undefined, chalk`This GitLab CI configuration is invalid: \`{blueBright ${filePath}}\`: \`{blueBright component.${interpolationKey}}\` cannot be used outside a component.`);
    return component[interpolationKey];
}

function validateInterpolationKey (ctx: any) {
    const {configFilePath, interpolationKey, inputsSpecification} = ctx;
    const invalidInterpolationKeyErr = chalk`This GitLab CI configuration is invalid: \`{blueBright ${configFilePath}}\`: unknown interpolation key: \`${interpolationKey}\`.`;
    assert.ok(inputsSpecification.spec.inputs?.[interpolationKey] !== undefined, invalidInterpolationKeyErr);
}

function validateInterpolationFunctions (ctx: any) {
    const {interpolationFunctions, configFilePath} = ctx;
    if (interpolationFunctions !== "") {
        ctx.writeStreams?.stderr(chalk`{black.bgYellowBright  WARN } interpolation functions is currently not supported via gitlab-ci-local. Functions will just be a no-op.\n`);
    }
    assert.ok(interpolationFunctions.split("|").length <= MAX_FUNCTIONS, chalk`This GitLab CI configuration is invalid: \`{blueBright ${configFilePath}}\`: too many functions in interpolation block.`);
}

function validateInput (ctx: any) {
    const {configFilePath, interpolationKey, inputsSpecification} = ctx;
    const inputValue = getInputValue(ctx);

    const expectedInputType = getExpectedInputType(ctx);
    assert.ok(INCLUDE_INPUTS_SUPPORTED_TYPES.includes(expectedInputType),
        chalk`This GitLab CI configuration is invalid: \`{blueBright ${configFilePath}}\`: header:spec:inputs:{blueBright ${interpolationKey}} input type unknown value: {blueBright ${expectedInputType}}.`);

    const inputType = Array.isArray(inputValue) ? "array" : typeof inputValue;
    assert.ok(inputType === expectedInputType,
        chalk`This GitLab CI configuration is invalid: \`{blueBright ${configFilePath}}\`: \`{blueBright ${interpolationKey}}\` input: provided value is not a {blueBright ${expectedInputType}}.`);

    const options = inputsSpecification.spec.inputs[interpolationKey]?.options;
    if (options) {
        if (inputType === "array") {
            for (const itemValue of inputValue) {
                assert.ok(options.includes(itemValue),
                    chalk`This GitLab CI configuration is invalid: \`{blueBright ${configFilePath}}\`: \`{blueBright ${interpolationKey}}\` input: \`{blueBright ${itemValue}}\` cannot be used because it is not in the list of allowed options.`);
            }
        } else {
            assert.ok(options.includes(inputValue),
                chalk`This GitLab CI configuration is invalid: \`{blueBright ${configFilePath}}\`: \`{blueBright ${interpolationKey}}\` input: \`{blueBright ${inputValue}}\` cannot be used because it is not in the list of allowed options.`);
        }
    }

    const regex = inputsSpecification.spec.inputs[interpolationKey]?.regex;
    if (regex) {
        let re: RE2JS;
        try {
            re = RE2JS.compile(regex);
        } catch {
            assert.ok(false, chalk`This GitLab CI configuration is invalid: \`{blueBright ${configFilePath}}\`: \`{blueBright ${interpolationKey}}\` input: regex \`{blueBright ${regex}}\` is not a valid regular expression.`);
        }
        assert.ok(re.test(String(inputValue)),
            chalk`This GitLab CI configuration is invalid: \`{blueBright ${configFilePath}}\`: \`{blueBright ${interpolationKey}}\` input: \`{blueBright ${inputValue}}\` does not match required regex: {blueBright ${regex}}.`);
    }
}

function parseIncludeInputs (ctx: any): {inputValue: any; inputType: InputType} {
    validateInterpolationKey(ctx);
    validateInterpolationFunctions(ctx);
    if (!ctx.skipInputValidation) validateInput(ctx);

    const inputValue = getInputValue(ctx);
    const inputType = ctx.skipInputValidation ? getActualInputType(inputValue, ctx) : getExpectedInputType(ctx);
    return {inputValue, inputType};
}

function getActualInputType (inputValue: any, ctx: any): InputType {
    const {configFilePath, interpolationKey} = ctx;
    let inputType: string = Array.isArray(inputValue) ? "array" : typeof inputValue;
    if (inputValue === null) {
        inputType = "null";
    }
    assert.ok(INCLUDE_INPUTS_SUPPORTED_TYPES.includes(inputType as InputType),
        chalk`This GitLab CI configuration is invalid: \`{blueBright ${configFilePath}}\`: \`{blueBright ${interpolationKey}}\` input: provided value has unsupported type {blueBright ${inputType}}.`);
    return inputType as InputType;
}

function getInputValue (ctx: any) {
    const {inputs, interpolationKey, configFilePath, inputsSpecification} = ctx;
    const inputValue = inputs?.[interpolationKey] ??
        inputsSpecification.spec.inputs[interpolationKey]?.default;
    assert.ok(inputValue !== undefined, chalk`This GitLab CI configuration is invalid: \`{blueBright ${configFilePath}}\`: \`{blueBright ${interpolationKey}}\` input: required value has not been provided.`);
    return inputValue;
}

function getExpectedInputType (ctx: any): InputType {
    const {interpolationKey, inputsSpecification} = ctx;
    return inputsSpecification.spec.inputs[interpolationKey]?.type ?? "string";
}
