import {RE2JS} from "re2js";

interface RegExpMatchAll extends Array<string | null> {
    index?: number;
    input?: string;
    groups: Record<string, string> | undefined;
}

export function matchRE2JS (text: string, o: RE2JS): Array<string> | null {
    let results: string[] | null = null;
    const matcher = o.matcher(text);
    while (matcher.find()) {
        const g = matcher.group();
        if (g == null || g === "") continue;
        results = results ?? [];
        results.push(g);
    }
    return results;
}

export function matchAllRE2JS (text: string, o: RE2JS): IterableIterator<RegExpMatchAll> {
    const matcher = o.matcher(text);

    function* iterator (): IterableIterator<RegExpMatchAll> {
        while (matcher.find()) {
            const match: RegExpMatchAll = [] as unknown as RegExpMatchAll;
            for (let i = 0; i <= matcher.groupCount(); i++) {
                match.push(matcher.group(i));
            }
            match.index = matcher.groups[0];
            match.input = text;

            if (matcher.namedGroups && Object.keys(matcher.namedGroups).length > 0) {
                const groups = Object.create(null);
                for (const [name, value] of Object.entries(matcher.namedGroups)) {
                    groups[name] = matcher.group(value);
                }
                match.groups = groups;
            } else {
                match.groups = undefined;
            }

            yield match;
        }
    }

    return iterator();
}
