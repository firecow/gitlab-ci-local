import {WriteStreamsMock} from "../../../src/write-streams";
import {handler} from "../../../src/handler";
import {initSpawnSpy, initSpawnSpyReject} from "../../mocks/utils.mock";
import {WhenStatics} from "../../mocks/when-statics";

describe("dependency-proxy", () => {
    beforeEach(() => {
        initSpawnSpy(WhenStatics.all);
    });

    describe("dependency proxy server not authenticated", () => {
        test("podman", async () => {

            initSpawnSpyReject([
                {
                    cmdArgs: "podman login gitlab.com:443".split(" "),
                    rejection: {
                        stderr: "Username: Error: getting username and password: reading username: EOF",
                    },
                },
            ]);

            const writeStreams = new WriteStreamsMock();

            const e: any = await handler({
                cwd: "tests/test-cases/dependency-proxy",
                containerExecutable: "podman",
            }, writeStreams).then(() => null, (error: unknown) => error);
            expect(e).toBeInstanceOf(Error);
            expect(e.message).toEqual("Please authenticate to the Dependency Proxy (gitlab.com:443) https://docs.gitlab.com/ee/user/packages/dependency_proxy/#authenticate-with-the-dependency-proxy");
        });

        test("docker", async () => {

            initSpawnSpyReject([
                {
                    cmdArgs: "docker login gitlab.com:443".split(" "),
                    rejection: {
                        stderr: "Cannot perform an interactive login from a non TTY device",
                    },
                },
            ]);

            const writeStreams = new WriteStreamsMock();
            const e: any = await handler({
                cwd: "tests/test-cases/dependency-proxy",
            }, writeStreams).then(() => null, (error: unknown) => error);
            expect(e).toBeInstanceOf(Error);
            expect(e.message).toEqual("Please authenticate to the Dependency Proxy (gitlab.com:443) https://docs.gitlab.com/ee/user/packages/dependency_proxy/#authenticate-with-the-dependency-proxy");
        });
    });

    test("should attempt to pull the correct image", async () => {
        const writeStreams = new WriteStreamsMock();

        const ciDependencyProxyServerAuthenticated = {
            cmdArgs: "docker login gitlab.com:443".split(" "),
            returnValue: "Login Succeeded",
        };
        initSpawnSpy([...WhenStatics.all, ciDependencyProxyServerAuthenticated]);

        const e: any = await handler({
            cwd: "tests/test-cases/dependency-proxy",
        }, writeStreams).then(() => null, (error: unknown) => error);
        expect(e).toBeInstanceOf(Error);
        // In ci environment, gitlab.com:443 is not authenticated, but at least this shows that we're pulling from the correct path
        expect(e.command).toEqual("docker pull gitlab.com:443/gcl/dependency_proxy/containers/busybox:latest");

    });

});
