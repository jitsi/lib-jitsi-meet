import { type MediaDescription } from 'sdp-transform';

import { MLineWrap } from './SdpTransformUtil';

describe('SdpTransformUtil', () => {
    describe('MLineWrap.removeGroupsWithSSRC', () => {
        const createMLine = () => new MLineWrap({
            ssrcGroups: [
                { semantics: 'FID', ssrcs: '200 300' },
                { semantics: 'FID', ssrcs: '12001 22001' }
            ]
        } as unknown as MediaDescription);

        it('removes the groups the SSRC is a member of', () => {
            const mLine = createMLine();

            mLine.removeGroupsWithSSRC(300);

            expect(mLine.ssrcGroups).toEqual([ { semantics: 'FID', ssrcs: '12001 22001' } ]);
        });

        it('keeps groups whose SSRCs only contain the SSRC digits', () => {
            const mLine = createMLine();

            mLine.removeGroupsWithSSRC(2001);

            expect(mLine.ssrcGroups.length).toBe(2);
        });
    });

    describe('MLineWrap.containsAnySSRCGroups', () => {
        it('returns false when ssrcGroups is undefined', () => {
            const mLine = new MLineWrap({
                ssrcGroups: undefined
            } as unknown as MediaDescription);

            expect(mLine.containsAnySSRCGroups()).toBe(false);
        });

        it('returns false when ssrcGroups is an empty array', () => {
            const mLine = new MLineWrap({
                ssrcGroups: []
            } as unknown as MediaDescription);

            expect(mLine.containsAnySSRCGroups()).toBe(false);
        });

        it('returns true when ssrcGroups has at least one group', () => {
            const mLine = new MLineWrap({
                ssrcGroups: [
                    { semantics: 'FID', ssrcs: '123 456' }
                ]
            } as unknown as MediaDescription);

            expect(mLine.containsAnySSRCGroups()).toBe(true);
        });
    });
});
