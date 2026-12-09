import { type MediaDescription } from 'sdp-transform';

import { MLineWrap, groupHasSSRC } from './SdpTransformUtil';

describe('SdpTransformUtil', () => {
    describe('groupHasSSRC', () => {
        it('matches only whole SSRCs', () => {
            const group = { ssrcs: '12001 22001' };

            expect(groupHasSSRC(group, 12001)).toBe(true);
            expect(groupHasSSRC(group, '22001')).toBe(true);
            expect(groupHasSSRC(group, 200)).toBe(false);
            expect(groupHasSSRC(group, '1200')).toBe(false);
        });
    });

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
});
