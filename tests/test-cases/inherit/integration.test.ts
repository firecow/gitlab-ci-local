import {WriteStreamsMock} from "../../../src/write-streams.js";
import {handler} from "../../../src/handler.js";
import {Job} from "../../../src/job.js";
import {initSpawnSpy} from "../../mocks/utils.mock.js";
import {WhenStatics} from "../../mocks/when-statics.js";

beforeAll(() => {
    initSpawnSpy(WhenStatics.all);
});


describe("inherit:variables", () => {
    test("false should disable inheritance of all global variables", async () => {
        const writeStreams = new WriteStreamsMock();
        await handler({
            file: ".gitlab-ci-inherit-variables.yml",
            cwd: "tests/test-cases/inherit",
            noColor: true,
            job: ["job1"],
        }, writeStreams);

        const filteredStdout = writeStreams.stdoutLines.filter(f => f.startsWith("job1 >")).join("\n");
        expect(filteredStdout).toEqual("");
    });

    test("list of specific variables should only inheritance the respective global variables", async () => {
        const writeStreams = new WriteStreamsMock();
        await handler({
            file: ".gitlab-ci-inherit-variables.yml",
            cwd: "tests/test-cases/inherit",
            noColor: true,
            job: ["job2"],
        }, writeStreams);

        const expected = `job2 > GCL_TESTS_VAR1=This is variable 1
job2 > GCL_TESTS_VAR2=This is variable 2`;

        const filteredStdout = writeStreams.stdoutLines.filter(f => f.startsWith("job2 >")).join("\n");
        expect(filteredStdout).toEqual(expected);
    });
});

test.concurrent("inherit:default", async () => {

    const writeStreams = new WriteStreamsMock();
    await handler({
        file: ".gitlab-ci-inherit-default.yml",
        cwd: "tests/test-cases/inherit",
        preview: true,
        stateDir: ".gitlab-ci-local-inherit-default",
    }, writeStreams);

    const expected = `
---
stages:
  - .pre
  - build
  - test
  - deploy
  - .post
inherit-default-true:
  script:
    - echo script
  image:
    name: busybox
  before_script: &ref_0
    - echo default before script
  after_script: &ref_1
    - echo default after script
  hooks: &ref_2
    pre_get_sources_script:
      - echo default hook
  id_tokens: &ref_3
    DEFAULT_TOKEN:
      aud: https://gitlab.com
  interruptible: true
  retry: 2
  tags:
    - saas-linux-medium-amd64-gpu-standard
  timeout: 10 minutes
inherit-default-false:
  inherit:
    default: false
  script:
    - echo script
inherit-default-before_script_and_image:
  inherit:
    default:
      - image
      - before_script
  script:
    - echo script
  image:
    name: busybox
  before_script: *ref_0
inherit-default-overridden:
  script:
    - echo script
  interruptible: false
  retry: 0
  tags:
    - docker
  image:
    name: busybox
  before_script: *ref_0
  after_script: *ref_1
  hooks: *ref_2
  id_tokens: *ref_3
  timeout: 10 minutes
`;

    expect(writeStreams.stdoutLines.join("\n")).toEqual(expected.trim());
});

test.concurrent("inherit:default gpu tag enables gpus", async () => {
    const writeStreams = new WriteStreamsMock();
    const jobs: Job[] = [];
    await handler({
        file: ".gitlab-ci-inherit-default.yml",
        cwd: "tests/test-cases/inherit",
        list: true,
        stateDir: ".gitlab-ci-local-inherit-default-gpu",
    }, writeStreams, jobs);

    expect(Object.fromEntries(jobs.map(job => [job.name, job.gpus]))).toEqual({
        "inherit-default-true": "all",
        "inherit-default-false": null,
        "inherit-default-before_script_and_image": null,
        "inherit-default-overridden": null,
    });
});
