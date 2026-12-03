import { $pres } from 'strophe.js';

import {
    findFirstInChildElements,
    getChildElementNS,
    getChildElementsByNamespace,
    getFirstChildElement,
    getLastChildElement,
    parseXML,
    stripXMLInvalidChars
} from './XMLUtils';

describe('getChildElementNS', () => {
    const message = parseXML(''
        + '<message xmlns="jabber:client">'
            + '<subject xmlns="urn:example:other">other</subject>'
            + '<o:body xmlns:o="urn:example:other">prefixed</o:body>'
            + '<x xmlns="urn:example:x"><thread xmlns="jabber:client">nested</thread></x>'
            + '<subject>own</subject>'
        + '</message>').documentElement;

    it('defaults to the namespace of the parent', () => {
        expect(getChildElementNS(message, 'subject')?.textContent).toBe('own');
        expect(getChildElementNS(message, 'body')).toBeNull();
    });

    it('matches the given namespace, with or without a prefix', () => {
        expect(getChildElementNS(message, 'subject', 'urn:example:other')?.textContent).toBe('other');
        expect(getChildElementNS(message, 'body', 'urn:example:other')?.textContent).toBe('prefixed');
    });

    it('only looks at direct children', () => {
        expect(getChildElementNS(message, 'thread')).toBeNull();
    });

    it('matches children with no namespace under a parent with no namespace', () => {
        const parent = parseXML('<parent><child>c</child></parent>').documentElement;

        expect(getChildElementNS(parent, 'child')?.textContent).toBe('c');
    });

    it('returns null for a missing element', () => {
        expect(getChildElementNS(null, 'subject')).toBeNull();
        expect(getChildElementNS(undefined, 'subject')).toBeNull();
    });
});

describe('stripXMLInvalidChars', () => {
    it('strips the XML-invalid C0 control characters', () => {
        // U+0000 - U+0008, U+000B, U+000C, U+000E - U+001F
        expect(stripXMLInvalidChars('\u0000\u0001\u0002\u0007\u0008\u000B\u000C\u000E\u001F')).toBe('');
        expect(stripXMLInvalidChars('a\u0000b\u000Bc\u000Cd\u001Fe')).toBe('abcde');
    });

    it('preserves the XML-valid whitespace characters', () => {
        expect(stripXMLInvalidChars('\u0009\u000A\u000D')).toBe('\u0009\u000A\u000D');
        expect(stripXMLInvalidChars('line1\tline2\nline3\rline4')).toBe('line1\tline2\nline3\rline4');
    });

    it('strips the non-characters U+FFFE and U+FFFF', () => {
        expect(stripXMLInvalidChars('a\uFFFEb\uFFFFc')).toBe('abc');
    });

    it('strips lone surrogates', () => {
        expect(stripXMLInvalidChars('a\uD800b\uDFFFc')).toBe('abc');
    });

    it('preserves astral characters encoded as surrogate pairs', () => {
        expect(stripXMLInvalidChars('emoji 😀 is fine')).toBe('emoji 😀 is fine');
        expect(stripXMLInvalidChars('\u{1F600}')).toBe('\u{1F600}');
    });

    it('preserves characters in the valid XML ranges', () => {
        expect(stripXMLInvalidChars('Hello, world! 123')).toBe('Hello, world! 123');
        // Boundary checks for the allowed ranges: U+20, U+D7FF, U+E000, U+FFFD
        expect(stripXMLInvalidChars('\u0020\uD7FF\uE000\uFFFD')).toBe('\u0020\uD7FF\uE000\uFFFD');
    });

    it('handles the empty string', () => {
        expect(stripXMLInvalidChars('')).toBe('');
    });
});

describe('getFirstChildElement / getLastChildElement', () => {
    // Text nodes between the elements, so that firstChild/lastChild are not elements.
    const parent = parseXML(
        '<parent> <first a="1"/> text <middle/> <transport ufrag="x"><fingerprint>abc</fingerprint></transport> tail '
        + '</parent>').documentElement;

    it('skip non-element nodes', () => {
        expect(getFirstChildElement(parent)?.tagName).toBe('first');
        expect(getLastChildElement(parent)?.tagName).toBe('transport');
    });

    it('filter by tag name', () => {
        expect(getFirstChildElement(parent, 'middle')?.tagName).toBe('middle');
        expect(getLastChildElement(parent, 'first')?.getAttribute('a')).toBe('1');
        expect(getFirstChildElement(parent, 'nope')).toBeNull();
        expect(getLastChildElement(parent, 'nope')).toBeNull();
    });

    it('only look at direct children', () => {
        expect(getFirstChildElement(parent, 'fingerprint')).toBeNull();
        expect(getLastChildElement(parent, 'fingerprint')).toBeNull();
    });

    it('return null for a missing node or a node with no element children', () => {
        expect(getFirstChildElement(null)).toBeNull();
        expect(getLastChildElement(undefined)).toBeNull();
        const empty = parseXML('<parent> just text </parent>').documentElement;

        expect(getFirstChildElement(empty)).toBeNull();
        expect(getLastChildElement(empty)).toBeNull();
    });

    it('do not depend on the element-traversal accessors', () => {
        // On React Native (xmldom) these do not exist; the helpers must work from childNodes alone.
        const bare = Object.create(null);

        bare.childNodes = [
            { nodeType: 3 },
            { nodeType: 1, tagName: 'a' },
            { nodeType: 8 },
            { nodeType: 1, tagName: 'b' },
            { nodeType: 3 }
        ];
        expect(getFirstChildElement(bare as unknown as Node)?.tagName).toBe('a');
        expect(getLastChildElement(bare as unknown as Node)?.tagName).toBe('b');
        expect(getLastChildElement(bare as unknown as Node, 'a')?.tagName).toBe('a');
    });
});

describe('getChildElementsByNamespace / findFirstInChildElements', () => {
    const NS = 'http://jabber.org/protocol/muc#user';

    // The second <x> is in the urn:x namespace. Its q:xmlns attribute has the local name xmlns, so a
    // [*|xmlns="..."] selector matches it, but the element is not in the muc#user namespace.
    const parent = parseXML(''
        + '<presence xmlns="jabber:client"> '
            + `<x xmlns="${NS}" id="first"><status code="110"/></x>`
            + `<x xmlns="urn:x" xmlns:q="urn:q" q:xmlns="${NS}" id="other-ns"><status code="307"/></x>`
            + `<x id="no-ns"><status code="307"/></x>`
            + `<other xmlns="${NS}" id="other-tag"/>`
            + `<wrapper><x xmlns="${NS}" id="nested"><status code="307"/></x></wrapper>`
            + `<x xmlns="${NS}" id="last"><item role="none"/></x>`
        + ' </presence>').documentElement;

    it('return only the direct children with the tag name and their own xmlns', () => {
        expect(getChildElementsByNamespace(parent, 'x', NS).map(e => e.getAttribute('id')))
            .toEqual([ 'first', 'last' ]);
    });

    it('do not return an element of another namespace which has a prefixed xmlns attribute', () => {
        expect(findFirstInChildElements(parent, 'x', NS, ':scope>status[code="307"]')).toBeNull();
    });

    it('search the selector in each matching child, in document order', () => {
        const status = findFirstInChildElements(parent, 'x', NS, ':scope>status[code="110"]');

        expect((status?.parentNode as Element)?.getAttribute('id')).toBe('first');
        expect(findFirstInChildElements(parent, 'x', NS, ':scope>item')?.getAttribute('role')).toBe('none');
    });

    it('match an element built with Strophe', () => {
        const pres = $pres().c('x', { xmlns: NS }).c('status', { code: '110' }).tree();

        expect(getChildElementsByNamespace(pres, 'x', NS).length).toBe(1);
        expect(findFirstInChildElements(pres, 'x', NS, ':scope>status[code="110"]')).not.toBeNull();
    });

    it('return nothing for a missing node', () => {
        expect(getChildElementsByNamespace(null, 'x', NS)).toEqual([]);
        expect(findFirstInChildElements(undefined, 'x', NS, ':scope>status')).toBeNull();
    });
});
