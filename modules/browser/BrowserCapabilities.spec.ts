import browser from './index';

describe('BrowserCapabilities', () => {
    it('isMacOS accepts the names of macOS of ua-parser-js 1 and 2', () => {
        const getOS = spyOn(browser, 'getOS');

        getOS.and.returnValue('Mac OS');
        expect(browser.isMacOS()).toBe(true);
        getOS.and.returnValue('macOS');
        expect(browser.isMacOS()).toBe(true);
        getOS.and.returnValue('Windows');
        expect(browser.isMacOS()).toBe(false);
    });

    describe('supportsVP9', () => {
        let isFirefox: jasmine.Spy;
        let isWebKitBased: jasmine.Spy;
        let version: number | undefined;

        beforeEach(() => {
            isFirefox = spyOn(browser, 'isFirefox').and.returnValue(true);
            isWebKitBased = spyOn(browser, 'isWebKitBased').and.returnValue(false);

            // Like the real helpers, both comparisons are false when the version is unknown.
            spyOn(browser, 'isVersionLessThan').and.callFake(v => version !== undefined && version < v);
            spyOn(browser, 'isVersionGreaterThan').and.callFake(v => version !== undefined && version > v);
        });

        it('is disabled on Firefox below 151 and on 154-162, enabled on 151-153 and 163+', () => {
            const expected: Record<number, boolean> = {
                150: false,
                151: true,
                153: true,
                154: false,
                159: false,
                162: false,
                163: true,
                170: true
            };

            for (const [ v, supported ] of Object.entries(expected)) {
                version = Number(v);
                expect(browser.supportsVP9()).withContext(`Firefox ${v}`).toBe(supported);
            }
        });

        it('stays enabled on Firefox when the version is unknown', () => {
            version = undefined;
            expect(browser.supportsVP9()).toBe(true);
        });

        it('does not depend on the version on other browsers', () => {
            isFirefox.and.returnValue(false);
            version = 159;
            expect(browser.supportsVP9()).toBe(true);
            isWebKitBased.and.returnValue(true);
            expect(browser.supportsVP9()).toBe(false);
        });
    });
});

