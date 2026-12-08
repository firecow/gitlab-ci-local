import {WriteStreamsMock} from "../../../src/write-streams.js";
import {handler} from "../../../src/handler.js";
import assert, {AssertionError} from "assert";
import {initSpawnSpy} from "../../mocks/utils.mock.js";
import {WhenStatics} from "../../mocks/when-statics.js";
import {Shell} from "../../../src/shell.js";

beforeAll(() => {
    initSpawnSpy(WhenStatics.all);
});

test.concurrent("include-component no component template file (protocol: https)", async () => {
    initSpawnSpy([WhenStatics.mockGitRemoteHttp]);

    const writeStreams = new WriteStreamsMock();
    try {
        await handler({
            cwd: "tests/test-cases/include-component/no-component-template-file",
            preview: true,
            stateDir: ".gitlab-ci-local-include-component-no-component-template-file-proto",
        }, writeStreams);
        expect(true).toBe(false);
    } catch (e: any) {
        assert.ok(e instanceof AssertionError, `Unexpected error thrown:\n ${e}`);
        expect(e.message).toBe("This GitLab CI configuration is invalid: component: `gitlab.com/components/go/potato@0.3.1`. One of the files [templates/potato.yml,templates/potato/template.yml] must exist in `gitlab.com/components/go`");
    }
});

test.concurrent("include-component component (protocol: https)", async () => {
    initSpawnSpy([WhenStatics.mockGitRemoteHttp]);

    const writeStreams = new WriteStreamsMock();
    await handler({
        cwd: "tests/test-cases/include-component/component",
        preview: true,
        stateDir: ".gitlab-ci-local-include-component-component-protocol-https",
    }, writeStreams);


    const expected = `---
stages:
  - .pre
  - format-override
  - build-override
  - test-override
  - .post
format-latest:
  image:
    name: golang:latest
  stage: format-override
  script:
    - go fmt $(go list ./... | grep -v /vendor/)
    - go vet $(go list ./... | grep -v /vendor/)
build-latest:
  image:
    name: golang:latest
  stage: build-override
  script:
    - mkdir -p mybinaries
    - go build -o mybinaries ./...
  artifacts:
    paths:
      - mybinaries
test-latest:
  image:
    name: golang:latest
  stage: test-override
  script:
    - go test -race $(go list ./... | grep -v /vendor/)`;

    expect(writeStreams.stdoutLines[0]).toEqual(expected);
});

test.concurrent("include-component component (protocol: https) (minor semver)", async () => {
    initSpawnSpy([WhenStatics.mockGitRemoteHttp]);

    const writeStreams = new WriteStreamsMock();
    await handler({
        cwd: "tests/test-cases/include-component/component-minor-semver",
        preview: true,
        stateDir: ".gitlab-ci-local-include-component-component-protocol-https-minor-s",
    }, writeStreams);


    const expected = `---
stages:
  - .pre
  - format-override
  - build-override
  - test-override
  - .post
format-latest:
  image:
    name: golang:latest
  stage: format-override
  script:
    - go fmt $(go list ./... | grep -v /vendor/)
    - go vet $(go list ./... | grep -v /vendor/)
build-latest:
  image:
    name: golang:latest
  stage: build-override
  script:
    - mkdir -p mybinaries
    - go build -o mybinaries ./...
  artifacts:
    paths:
      - mybinaries
test-latest:
  image:
    name: golang:latest
  stage: test-override
  script:
    - go test -race $(go list ./... | grep -v /vendor/)`;

    expect(writeStreams.stdoutLines[0]).toEqual(expected);
});

test.concurrent("include-component component (protocol: https) (major semver)", async () => {
    initSpawnSpy([WhenStatics.mockGitRemoteHttp]);

    const writeStreams = new WriteStreamsMock();
    await handler({
        cwd: "tests/test-cases/include-component/component-minor-semver",
        preview: true,
        stateDir: ".gitlab-ci-local-include-component-component-protocol-https-major-s",
    }, writeStreams);


    const expected = `---
stages:
  - .pre
  - format-override
  - build-override
  - test-override
  - .post
format-latest:
  image:
    name: golang:latest
  stage: format-override
  script:
    - go fmt $(go list ./... | grep -v /vendor/)
    - go vet $(go list ./... | grep -v /vendor/)
build-latest:
  image:
    name: golang:latest
  stage: build-override
  script:
    - mkdir -p mybinaries
    - go build -o mybinaries ./...
  artifacts:
    paths:
      - mybinaries
test-latest:
  image:
    name: golang:latest
  stage: test-override
  script:
    - go test -race $(go list ./... | grep -v /vendor/)`;

    expect(writeStreams.stdoutLines[0]).toEqual(expected);
});

test.concurrent("include-component component (protocol: https) (~latest semver)", async () => {
    initSpawnSpy([WhenStatics.mockGitRemoteHttp]);

    const writeStreams = new WriteStreamsMock();
    await handler({
        cwd: "tests/test-cases/include-component/component-latest-semver",
        preview: true,
        stateDir: ".gitlab-ci-local-include-component-component-protocol-https-latest-",
    }, writeStreams);

    // Should not throw error
    // NOTE: potentially this test might be flaky as we're pulling the latest gitlab component
});

test.concurrent("include-component local component", async () => {
    const sha = Shell.syncSpawn(["git", "rev-parse", "HEAD"]).stdout.trimEnd();;
    const writeStreams = new WriteStreamsMock();

    await handler({
        cwd: "tests/test-cases/include-component/component-local",
        preview: true,
        stateDir: ".gitlab-ci-local-include-component-local-component",
    }, writeStreams);
    const expected = `---
stages:
  - .pre
  - my-stage
  - .post
component-job:
  script:
    - echo job 1 from my-component (${sha}/${sha}).
    - Sha is ${sha}
  stage: my-stage`;

    expect(writeStreams.stdoutLines[0]).toEqual(expected);
});

test.concurrent("include-component component (non semver tag)", async () => {
    initSpawnSpy([WhenStatics.mockGitRemoteHttp]);

    const writeStreams = new WriteStreamsMock();
    await handler({
        cwd: "tests/test-cases/include-component/component-non-semver-tag",
        preview: true,
        stateDir: ".gitlab-ci-local-include-component-non-semver-tag",
    }, writeStreams);

    const expected = `---
stages:
  - .pre
  - build
  - test
  - deploy
  - .post
component-job:
  script:
    - echo job 1
  stage: test`;

    expect(writeStreams.stdoutLines[0]).toEqual(expected);
});
