import chalk from "chalk-template";
import {Job, safeDockerString} from "./job.js";
import {Parser} from "./parser.js";
import {WriteStreams} from "./write-streams.js";
import {Executor} from "./executor.js";
import fs from "fs-extra";
import {Argv} from "./argv.js";
import {AssertionError} from "node:assert";
import {buildReport, writeReport} from "./report.js";

export class Commander {

    static async runPipeline (argv: Argv, parser: Parser, writeStreams: WriteStreams, reportJsonPath: string | null = null) {
        const jobs = parser.jobs;
        const stages = parser.stages;

        let potentialStarters = [...jobs.values()];
        potentialStarters = potentialStarters.filter(j => j.when !== "never");
        potentialStarters = potentialStarters.filter(j => j.when !== "manual" || argv.manual.includes(j.name));
        await Commander.runLoop(argv, jobs, stages, potentialStarters, jobs, parser.pipelineIid, reportJsonPath);
        await Commander.printReport({
            cwd: argv.cwd,
            showTimestamps: argv.showTimestamps,
            stateDir: argv.stateDir,
            writeStreams: writeStreams,
            jobs: jobs,
            stages: stages,
            jobNamePad: parser.jobNamePad,
            pipelineIid: parser.pipelineIid,
            reportJsonPath,
        });
    }

    static async runJobsInStage (argv: Argv, parser: Parser, writeStreams: WriteStreams, reportJsonPath: string | null = null) {
        const jobs = parser.jobs.filter(j => j.stage === argv.stage);
        const stages = parser.stages;

        let potentialStarters = [...jobs.values()];
        potentialStarters = potentialStarters.filter(j => j.when !== "never");
        potentialStarters = potentialStarters.filter(j => j.when !== "manual" || argv.manual.includes(j.name));
        potentialStarters = potentialStarters.filter(j => j.stage === argv.stage);
        await Commander.runLoop(argv, jobs, stages, potentialStarters, jobs, parser.pipelineIid, reportJsonPath);
        await Commander.printReport({
            cwd: argv.cwd,
            showTimestamps: argv.showTimestamps,
            stateDir: argv.stateDir,
            writeStreams: writeStreams,
            jobs: jobs,
            stages: stages,
            jobNamePad: parser.jobNamePad,
            pipelineIid: parser.pipelineIid,
            reportJsonPath,
        });
    }

    static async runJobs (argv: Argv, parser: Parser, writeStreams: WriteStreams, reportJsonPath: string | null = null) {
        const needs = argv.needs || argv.onlyNeeds;
        const jobArgs = argv.job;
        const jobs = parser.jobs;
        const stages = parser.stages;

        const potentialStarters: Job[] = [];
        const jobSet = needs ? new Set(jobs) : new Set<Job>();
        jobArgs.forEach(jobArgName => {
            const baseJobs = jobs.filter(j => j.baseName === jobArgName || j.name === jobArgName);
            for (const b of baseJobs) {
                jobSet.add(b);
                if (needs) {
                    potentialStarters.push(...Executor.getPastToWaitFor(jobs, stages, b, argv.manual));
                }
                potentialStarters.push(b);
            }
        });

        if (potentialStarters.length === 0) {
            throw new AssertionError({message: chalk`{blueBright ${jobArgs.join(",")}} could not be found`});
        }

        const starters = argv.onlyNeeds ?
            potentialStarters.filter(p => !jobArgs.includes(p.name)) :
            potentialStarters;

        await Commander.runLoop(argv, Array.from(jobSet), stages, starters, jobs, parser.pipelineIid, reportJsonPath);
        await Commander.printReport({
            cwd: argv.cwd,
            showTimestamps: argv.showTimestamps,
            stateDir: argv.stateDir,
            writeStreams: writeStreams,
            jobs: jobs,
            stages: stages,
            jobNamePad: parser.jobNamePad,
            pipelineIid: parser.pipelineIid,
            reportJsonPath,
        });
    }

    /** Runs the executor loop; if it throws (e.g. a rejected `job.start()`), still writes the --report-json report
     *  before rethrowing, since a failed run is exactly when a consumer needs it. */
    private static async runLoop (argv: Argv, runJobs: ReadonlyArray<Job>, stages: readonly string[], starters: Job[], reportJobs: ReadonlyArray<Job>, pipelineIid: number, reportJsonPath: string | null) {
        try {
            await Executor.runLoop(argv, runJobs, stages, starters);
        } catch (err) {
            if (reportJsonPath) {
                await writeReport(reportJsonPath, buildReport({pipelineIid, jobs: reportJobs, cwd: argv.cwd, stateDir: argv.stateDir}))
                    .catch(() => { /* surface the original run error, not a secondary write failure */ });
            }
            throw err;
        }
    }

    static async printReport ({cwd, stateDir, showTimestamps, writeStreams, jobs, stages, jobNamePad, pipelineIid, reportJsonPath}: {
        cwd: string;
        showTimestamps: boolean;
        stateDir: string;
        writeStreams: WriteStreams;
        jobs: ReadonlyArray<Job>;
        stages: readonly string[];
        jobNamePad: number;
        pipelineIid: number;
        reportJsonPath: string | null;
    }) {

        writeStreams.stdout("\n");

        const renderDuration = (duration: string) => showTimestamps ? ` [${duration.padStart(7)}]` : "";

        const preScripts: {successful: Job[]; failed: Job[]; warned: Job[]} = {
            successful: [],
            failed: [],
            warned: [],
        };
        const afterScripts: {warned: Job[]} = {
            warned: [],
        };

        for (const job of jobs.values()) {
            if (job.started && job.afterScriptsExitCode !== 0) {
                afterScripts.warned.push(job);
            }
        }

        for (const job of jobs.values()) {
            if (!job.started) {
                continue;
            }

            if (job.jobStatus === "success") {
                preScripts.successful.push(job);
            } else if (job.jobStatus === "warning") {
                preScripts.warned.push(job);
            } else {
                preScripts.failed.push(job);
            }
        }

        if (preScripts.successful.length > 0) {
            preScripts.successful.sort((a, b) => stages.indexOf(a.stage) - stages.indexOf(b.stage));
            preScripts.successful.forEach(({argv, coveragePercent, name, prettyDuration}) => {
                let prefix = "";
                if (argv.childPipelineDepth > 0) prefix = `[${argv.variable.GCL_TRIGGERER}] -> `;

                const namePad = name.padEnd(jobNamePad);
                writeStreams.stdout(chalk`{black.bgGreenBright  PASS }${renderDuration(prettyDuration)} {blueBright ${prefix}${namePad}}`);
                if (coveragePercent) {
                    writeStreams.stdout(chalk` ${coveragePercent}% {grey coverage}`);
                }
                writeStreams.stdout("\n");
            });
        }

        if (preScripts.warned.length > 0) {
            preScripts.warned.sort((a, b) => stages.indexOf(a.stage) - stages.indexOf(b.stage));
            const outputLogs = await Promise.all(preScripts.warned.map(({name}) => fs.readFile(`${cwd}/${stateDir}/output/${safeDockerString(name)}.log`, "utf8")));
            for (const [index, {name, prettyDuration}] of preScripts.warned.entries()) {
                const namePad = name.padEnd(jobNamePad);
                writeStreams.stdout(chalk`{black.bgYellowBright  WARN }${renderDuration(prettyDuration)} {blueBright ${namePad}}  pre_script\n`);
                // eslint-disable-next-line no-control-regex
                for (const line of outputLogs[index].split(/\r?\n/).filter(j => !j.replaceAll(/\u001B\[[\d;]*m/g, "").startsWith("$ ")).filter(j => j !== "").slice(-3)) {
                    writeStreams.stdout(chalk`  {yellow >} ${line}\n`);
                }
            }
        }

        if (afterScripts.warned.length > 0) {
            afterScripts.warned.sort((a, b) => stages.indexOf(a.stage) - stages.indexOf(b.stage));
            afterScripts.warned.forEach(({name, prettyDuration}) => {
                const namePad = name.padEnd(jobNamePad);
                writeStreams.stdout(chalk`{black.bgYellowBright  WARN }${renderDuration(prettyDuration)} {blueBright ${namePad}}  after_script\n`);
            });
        }

        if (preScripts.failed.length > 0) {
            preScripts.failed.sort((a, b) => stages.indexOf(a.stage) - stages.indexOf(b.stage));
            const outputLogs = await Promise.all(preScripts.failed.map(({name}) => fs.readFile(`${cwd}/${stateDir}/output/${safeDockerString(name)}.log`, "utf8")));
            for (const [index, {name, prettyDuration}] of preScripts.failed.entries()) {
                const namePad = name.padEnd(jobNamePad);
                writeStreams.stdout(chalk`{black.bgRed  FAIL }${renderDuration(prettyDuration)} {blueBright ${namePad}}\n`);
                // eslint-disable-next-line no-control-regex
                for (const line of outputLogs[index].split(/\r?\n/).filter(j => !j.replaceAll(/\u001B\[[\d;]*m/g, "").startsWith("$ ")).filter(j => j !== "").slice(-3)) {
                    writeStreams.stdout(chalk`  {red >} ${line}\n`);
                }
            }
        }

        for (const job of preScripts.successful) {
            const e = job.environment;
            if (e == null) {
                continue;
            }
            const name = e.name;
            const url = e.url;
            writeStreams.stdout(chalk`{blueBright ${job.name}} environment: \{ name: {bold ${name}}`);
            if (url != null) {
                writeStreams.stdout(chalk`, url: {bold ${url}}`);
            }
            writeStreams.stdout(" }\n");
        }

        if (reportJsonPath) {
            await writeReport(reportJsonPath, buildReport({pipelineIid, jobs, cwd, stateDir}));
        }
    }

    static runList (parser: Parser, writeStreams: WriteStreams, listAll: boolean) {
        const stages = parser.stages;
        let jobs = [...parser.jobs.values()];
        jobs.sort((a, b) => {
            return stages.indexOf(a.stage) - stages.indexOf(b.stage);
        });

        let whenPadEnd = 4;
        for (const j of jobs) whenPadEnd = Math.max(j.when.length, whenPadEnd);

        let stagePadEnd = 5;
        for (const s of stages) stagePadEnd = Math.max(s.length, stagePadEnd);

        let descriptionPadEnd = 11;
        for (const j of jobs) descriptionPadEnd = Math.max(j.description.length, descriptionPadEnd);

        let environmentPadEnd = 11;
        for (const j of jobs) environmentPadEnd = Math.max((j.environment?.name ?? "").length, environmentPadEnd);

        const jobNamePad = parser.jobNamePad;

        if (!listAll) {
            jobs = jobs.filter(j => j.when !== "never");
        }

        writeStreams.stdout(chalk`{grey ${"name".padEnd(jobNamePad)}  ${"description".padEnd(descriptionPadEnd)}}  `);
        writeStreams.stdout(chalk`{grey ${"stage".padEnd(stagePadEnd)}  ${"when".padEnd(whenPadEnd)}}  `);
        writeStreams.stdout(chalk`{grey allow_failure  ${"environment".padEnd(environmentPadEnd)}  needs}\n`);

        const renderLine = (job: Job) => {
            const needs = Commander.formatNeeds(job);
            const allowFailure = Commander.formatAllowFailure(job.allowFailure);
            const environment = job.environment?.name ?? "";
            let jobLine = chalk`{blueBright ${job.name.padEnd(jobNamePad)}}  ${job.description.padEnd(descriptionPadEnd)}  `;
            jobLine += chalk`{yellow ${job.stage.padEnd(stagePadEnd)}}  ${job.when.padEnd(whenPadEnd)}  ${allowFailure.padEnd(13)}  ${environment.padEnd(environmentPadEnd)}`;
            if (needs !== null) {
                jobLine += chalk`  [{blueBright ${needs}}]`;
            }
            writeStreams.stdout(`${jobLine}\n`);
        };

        jobs.forEach((job) => { renderLine(job); });
    }

    static runJson (parser: Parser, writeStreams: WriteStreams) {
        const jobs = [...parser.jobs.values()];
        const json: any[] = [];

        jobs.forEach((job) => {
            json.push({
                name: job.name,
                description: job.description,
                stage: job.stage,
                when: job.when,
                allow_failure: job.allowFailure,
                needs: job.needs?.filter(n => !n.project && !n.pipeline),
                ...job.rules ? {rules: job.rules} : {},
            });
        });

        writeStreams.stdout(`${JSON.stringify(json, null, 2)}\n`);
    }

    static runCsv (parser: Parser, writeStreams: WriteStreams, all: boolean) {
        const stages = parser.stages;
        let jobs = [...parser.jobs.values()];
        jobs.sort((a, b) => {
            return stages.indexOf(a.stage) - stages.indexOf(b.stage);
        });

        if (!all) {
            jobs = jobs.filter(j => j.when !== "never");
        }

        writeStreams.stdout("name;stage;when;allowFailure;environment;needs\n");

        jobs.forEach((job) => {
            const needs = Commander.formatNeeds(job);
            const needsStr = needs === null ? "" : `[${needs.join(",")}]`;
            const allowFailure = Commander.formatAllowFailure(job.allowFailure);
            const environment = job.environment?.name ?? "";
            const row = [job.name, job.stage, job.when, allowFailure, environment, needsStr].join(";");
            writeStreams.stdout(`${row}\n`);
        });
    }

    static validateDependencyChain (parser: Parser) {
        const allJobs = parser.jobs;
        // This is only the jobs that will actually run
        const activeJobs = allJobs.filter(j => j.when !== "never");
        // Validate considering all manual jobs that can be triggered are triggered.
        const activeManualJobNames = activeJobs.filter(j => j.when === "manual").map(j => j.name);
        const stages = parser.stages;
        // This will throw an assertion errror if the dependency chain is broken due to needs keyword on specific events without having to run the full pipeline
        Executor.getStartCandidates(allJobs, stages, activeJobs, activeManualJobNames);

        const activeJobNames = new Set(activeJobs.map(job => job.name));
        // This willl throw an assertion error if the dependency chain is broken due to dependencies keyword (a job depending on artifacts from a job that will never run) without having to run the full pipeline
        for (const job of activeJobs) {
            if (job.dependencies) {
                for (const dependency of job.dependencies) {
                    if (!activeJobNames.has(dependency)) {
                        throw new AssertionError({message: chalk`{blueBright ${dependency}} is when:never, but its depended on by {blueBright ${job.name}}`});
                    }
                }
            }
        }
    }

    /** Returns `[code1,code2]` for exit_codes, `true`/`false` otherwise. */
    private static formatAllowFailure (allowFailure: Job["allowFailure"]): string {
        if (typeof allowFailure === "object") {
            const codes = Array.isArray(allowFailure.exit_codes) ? allowFailure.exit_codes : [allowFailure.exit_codes];
            return `[${codes.join(",")}]`;
        }
        return allowFailure ? "true" : "false";
    }

    /** Returns `[job1, job2]` when needs lists jobs, `[]` when explicitly set to no dependencies, or nothing when unset (job follows stage ordering). */
    private static formatNeeds (job: Job): string[] | null {
        if (job.needs === null) return null;
        return job.needs.filter(n => !n.project && !n.pipeline).map(n => n.job);
    }
}
