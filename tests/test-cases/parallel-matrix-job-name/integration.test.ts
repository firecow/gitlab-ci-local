import {WriteStreamsMock} from "../../../src/write-streams.js";
import {handler} from "../../../src/handler.js";
import chalk from "chalk-template";

const cwd = "tests/test-cases/parallel-matrix-job-name";

test.concurrent("parallel-matrix-job-name --list-json names the jobs like GitLab and lists a redefined job once", async () => {
    const writeStreams = new WriteStreamsMock();
    await handler({
        cwd,
        listJson: true,
        stateDir: ".gitlab-ci-local-parallel-matrix-job-name-list-json",
    }, writeStreams);

    expect(JSON.parse(writeStreams.stdoutLines.join("\n")).map((job: any) => job.name)).toEqual([
        "build_job: [1, A]",
        "build_job: [1, B]",
        "build_job: [2, A]",
        "build_job: [2, B]",
        "deploy_job: [3, C]",
        "deploy_job: [3, D]",
        "deploy_job: [4, C]",
        "deploy_job: [4, D]",
        "fetch",
        "fetch-with-needs",
    ]);
});

test.concurrent("parallel-matrix-job-name <deploy_job: [3, D]> needs one permutation by its name", async () => {
    const writeStreams = new WriteStreamsMock();
    await handler({
        cwd,
        job: ["deploy_job: [3, D]"],
        needs: true,
        shellIsolation: true,
        stateDir: ".gitlab-ci-local-parallel-matrix-job-name-needs",
    }, writeStreams);

    expect(writeStreams.stdoutLines.filter(line => line.includes(" PASS "))).toEqual([
        chalk`{black.bgGreenBright  PASS } {blueBright build_job: [1, A] }`,
        chalk`{black.bgGreenBright  PASS } {blueBright deploy_job: [3, D]}`,
    ]);
    expect(writeStreams.stdoutLines).toContain(chalk`{blueBright deploy_job: [3, D]} {greenBright >} redefined build-1-A.txt`);
});

test.concurrent("parallel-matrix-job-name dependencies fetch the artifacts of one permutation by its name", async () => {
    const writeStreams = new WriteStreamsMock();
    await handler({
        cwd,
        shellIsolation: true,
        stateDir: ".gitlab-ci-local-parallel-matrix-job-name-dependencies",
    }, writeStreams);

    expect(writeStreams.stdoutLines).toEqual(expect.arrayContaining([
        chalk`{blueBright fetch             } {greenBright >} fetched build-2-B.txt`,
        chalk`{blueBright fetch-with-needs  } {greenBright >} fetched build-1-B.txt`,
    ]));
});
