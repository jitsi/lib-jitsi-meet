import { $pres, Strophe } from 'strophe.js';

import { XMPPEvents } from '../../service/xmpp/XMPPEvents';

import ChatRoom, { parser } from './ChatRoom';
import Moderator from './moderator';
import XMPP from './xmpp';
import XmppConnection from './XmppConnection';
import { IPresenceNode } from './SignalingLayerImpl';

// Mock connection interface for tests
interface IMockConnection {
    send: () => void;
}

// Mock XMPP interface for tests
interface IMockXMPP {
    moderator: Moderator;
    options: Record<string, any>;
    addListener: () => void;
}

// Jasmine types for spies
declare let spyOn: (object: any, method: string) => jasmine.Spy;
declare let jasmine: any;

// This rule makes creating the xml elements take up way more
// space than necessary.
/* eslint-disable newline-per-chained-call */
// These rules makes the xml strings harder to read
/* eslint-disable operator-linebreak, max-len */

describe('ChatRoom', () => {
    describe('packet2JSON', () => {
        let nodes: IPresenceNode[] = [];

        beforeEach(() => {
            nodes = [];
        });

        it('translates attributes correctly', () => {
            const p = $pres({
                to: 'tojid',
                from: 'fromjid'
            })
            .c('fake-with-attr', {
                fakeAttr1: 'attrValue1',
                fakeAttr2: 'attrValue2'
            }).up();

            parser.packet2JSON(p.tree(), nodes);
            expect(nodes.length).toBe(1);

            const fakeWithAttr = nodes
                .find((n) => n.tagName === 'fake-with-attr');

            expect(fakeWithAttr).toBeTruthy();
            expect(Object.keys(fakeWithAttr!.attributes).length).toEqual(2);
            expect(fakeWithAttr!.attributes.fakeAttr1).toBeTruthy();
            expect(fakeWithAttr!.attributes.fakeAttr1).toEqual('attrValue1');
            expect(fakeWithAttr!.attributes.fakeAttr2).toBeTruthy();
            expect(fakeWithAttr!.attributes.fakeAttr2).toEqual('attrValue2');
            expect(fakeWithAttr!.children.length).toEqual(0);
            expect(fakeWithAttr!.value).toBeFalsy();
        });

        it('translates element text correctly', () => {
            const p = $pres({
                to: 'tojid',
                from: 'fromjid'
            })
            .c('element-name').t('element-name-text').up();

            parser.packet2JSON(p.tree(), nodes);

            expect(nodes.length).toBe(1);
            const elem = nodes.find((n: IPresenceNode) => n.tagName === 'element-name');

            expect(elem).toBeTruthy();
            expect(Object.keys(elem!.attributes).length).toEqual(0);
            expect(elem!.children.length).toEqual(0);
            expect(elem!.value).toEqual('element-name-text');
        });

        it('translates elements with children correctly', () => {
            const p = $pres({
                to: 'tojid',
                from: 'fromjid'
            })
            .c('identity')
                .c('user')
                    .c('id').t('id-text').up()
                    .c('name').t('name-text').up()
                    .c('avatar').t('avatar-text').up()
                .up()
                .c('group').t('group-text').up()
            .up();

            parser.packet2JSON(p.tree(), nodes);

            const identity = nodes.find((n: IPresenceNode) => n.tagName === 'identity');

            expect(identity).toBeTruthy();
            expect(Object.keys(identity!.attributes).length).toEqual(0);
            expect(identity!.children.length).toEqual(2);
            {
                const user = identity!.children
                    .find((n: IPresenceNode) => n.tagName === 'user');

                expect(user).toBeTruthy();
                expect(Object.keys(user!.attributes).length).toEqual(0);
                expect(user!.children.length).toEqual(3);
                {
                    const id = user!.children
                        .find((n: IPresenceNode) => n.tagName === 'id');

                    expect(id).toBeTruthy();
                    expect(Object.keys(id!.attributes).length).toEqual(0);
                    expect(id!.children.length).toEqual(0);
                    expect(id!.value).toEqual('id-text');
                }
                {
                    const name = user!.children
                        .find((n: IPresenceNode) => n.tagName === 'name');

                    expect(name).toBeTruthy();
                    expect(Object.keys(name!.attributes).length).toEqual(0);
                    expect(name!.children.length).toEqual(0);
                    expect(name!.value).toEqual('name-text');
                }
                {
                    const avatar = user!.children
                        .find((n: IPresenceNode) => n.tagName === 'avatar');

                    expect(avatar).toBeTruthy();
                    expect(Object.keys(avatar!.attributes).length).toEqual(0);
                    expect(avatar!.children.length).toEqual(0);
                    expect(avatar!.value).toEqual('avatar-text');
                }
                expect(user!.value).toBeFalsy();
            }
            {
                const group = identity!.children
                    .find((n: IPresenceNode) => n.tagName === 'group');

                expect(group).toBeTruthy();
                expect(Object.keys(group!.attributes).length).toEqual(0);
                expect(group!.children.length).toEqual(0);
                expect(group!.value).toEqual('group-text');
            }
            expect(identity!.value).toBeFalsy();
        });
    });

    describe('json2packet', () => {
        const build = (value: any) => {
            const pres = $pres({ to: 'tojid' });

            parser.json2packet([ {
                attributes: { xmlns: 'http://jabber.org/protocol/nick' },
                tagName: 'nick',
                value
            } ], pres);

            return pres.tree().getElementsByTagName('nick')[0].textContent;
        };

        it('strips the characters that XML does not allow', () => {
            expect(build('Anna\u0002 Smith')).toBe('Anna Smith');
        });

        it('keeps the characters that XML allows', () => {
            expect(build('Zoë 😀 <&>')).toBe('Zoë 😀 <&>');
        });

        it('accepts values that are not strings', () => {
            expect(build(1766600000000)).toBe('1766600000000');
            expect(build(true)).toBe('true');
        });
    });

    describe('onPresence', () => {
        let room: ChatRoom;
        let emitterSpy: jasmine.Spy;

        beforeEach(() => {
            const xmpp: IMockXMPP = {
                moderator: new Moderator({
                    options: {}
                } as any),
                options: {},
                addListener: () => {} // eslint-disable-line no-empty-function
            };

            room = new ChatRoom(
                {} as XmppConnection /* connection */,
                'jid',
                'password',
                xmpp as any,
                {} /* options */);
            emitterSpy = spyOn(room.eventEmitter, 'emit');
        });
        it('does not throw for a participant property when no listener is set', () => {
            // The lobby room never gets a participant property listener. An exception here would make Strophe remove
            // all the handlers of the connection.
            const presStr = '' +
                '<presence to="tojid" from="fromjid">' +
                    '<x xmlns=\'http://jabber.org/protocol/muc#user\'>' +
                        '<item jid=\'fulljid\'/>' +
                    '</x>' +
                    '<jitsi_participant_someProperty>some-value</jitsi_participant_someProperty>' +
                '</presence>';
            const pres = new DOMParser().parseFromString(presStr, 'text/xml').documentElement;

            expect(() => room.onPresence(pres)).not.toThrow();
        });

        it('parses status correctly', () => {
            const presStr = '' +
                '<presence to="tojid" from="fromjid">' +
                    '<x xmlns=\'http://jabber.org/protocol/muc#user\'>' +
                        '<item jid=\'fulljid\'/>' +
                    '</x>' +
                    '<status>status-text</status>' +
                '</presence>';
            const pres = new DOMParser().parseFromString(presStr, 'text/xml').documentElement;

            room.onPresence(pres);
            expect(emitterSpy.calls.count()).toEqual(3);
            expect(emitterSpy.calls.argsFor(0)).toEqual([
                XMPPEvents.PRESENCE_RECEIVED,
                jasmine.any(Object)
            ]);
            expect(emitterSpy.calls.argsFor(1)).toEqual([
                XMPPEvents.MUC_JOIN_IN_PROGRESS
            ]);
            expect(emitterSpy.calls.argsFor(2)).toEqual([
                XMPPEvents.MUC_MEMBER_JOINED,
                'fromjid',
                undefined, // nick
                null, // role
                false, // isHiddenDomain
                undefined, // statsID
                'status-text',
                undefined,
                undefined,
                'fulljid',
                undefined, // features
                0, // isReplaceParticipant
                undefined // isSilent
            ]);
        });

        describe('nick', () => {
            /**
             * Passes a presence with the given nick elements to the room.
             *
             * @param nicks - The nick elements of the presence.
             */
            function onPresenceWithNicks(nicks: string): void {
                const presStr = '' +
                    '<presence to="tojid" from="fromjid">' +
                        '<x xmlns="http://jabber.org/protocol/muc#user">' +
                            '<item jid="fulljid"/>' +
                        '</x>' +
                        nicks +
                    '</presence>';

                room.onPresence(new DOMParser().parseFromString(presStr, 'text/xml').documentElement);
            }

            /**
             * Returns the nick of the MUC_MEMBER_JOINED event.
             */
            function joinedNick(): string | undefined {
                const call = emitterSpy.calls.allArgs().find(args => args[0] === XMPPEvents.MUC_MEMBER_JOINED);

                expect(call).toBeDefined();

                return call[2];
            }

            /**
             * Returns the display names of the DISPLAY_NAME_CHANGED events.
             */
            function displayNameChanges(): string[] {
                return emitterSpy.calls.allArgs()
                    .filter(args => args[0] === XMPPEvents.DISPLAY_NAME_CHANGED)
                    .map(args => args[2]);
            }

            it('reads the nick in the nick namespace', () => {
                onPresenceWithNicks('<nick xmlns="http://jabber.org/protocol/nick">Alice</nick>');

                expect(joinedNick()).toBe('Alice');
                expect(displayNameChanges()).toEqual([ 'Alice' ]);
            });

            it('reads only the first nick in the nick namespace', () => {
                onPresenceWithNicks(
                    '<nick xmlns="http://jabber.org/protocol/nick">Alice</nick>' +
                    '<nick xmlns="http://jabber.org/protocol/nick">Second</nick>');

                expect(joinedNick()).toBe('Alice');
                expect(displayNameChanges()).toEqual([ 'Alice' ]);
            });

            it('ignores a nick in another namespace', () => {
                onPresenceWithNicks('<nick xmlns="urn:example:nick">Second</nick>');

                expect(joinedNick()).toBeUndefined();
                expect(displayNameChanges()).toEqual([]);
            });

            it('reads the nick in the nick namespace after a nick in another namespace', () => {
                onPresenceWithNicks(
                    '<nick xmlns="http://jabber.org/protocol/nick">Alice</nick>' +
                    '<nick xmlns="urn:example:nick">Second</nick>');

                expect(joinedNick()).toBe('Alice');
                expect(displayNameChanges()).toEqual([ 'Alice' ]);
            });
        });

        it('parses muc user item correctly', () => {
            const presStr = '' +
                '<presence to="tojid" from="fromjid">' +
                    '<x xmlns="http://jabber.org/protocol/muc#user">' +
                        '<item jid="jid=attr" affiliation="affiliation-attr" role="role-attr"/>' +
                    '</x>' +
                '</presence>';
            const pres = new DOMParser().parseFromString(presStr, 'text/xml').documentElement;

            room.onPresence(pres);
            expect(emitterSpy.calls.count()).toEqual(3);
            expect(emitterSpy.calls.argsFor(0)).toEqual([
                XMPPEvents.PRESENCE_RECEIVED,
                jasmine.any(Object)
            ]);
            expect(emitterSpy.calls.argsFor(1)).toEqual([
                XMPPEvents.MUC_JOIN_IN_PROGRESS
            ]);

            expect(emitterSpy).toHaveBeenCalledWith(
                XMPPEvents.MUC_MEMBER_JOINED,
                'fromjid',
                undefined, // nick
                'role-attr', // role
                jasmine.any(Boolean), // isHiddenDomain
                undefined, // statsID
                undefined,
                undefined,
                undefined,
                'jid=attr',
                undefined, // features
                0, // isReplaceParticipant
                undefined); // isSilent
        });

        it('reads the muc user item from the direct child of the presence', () => {
            const presStr = '' +
                '<presence to="tojid" from="fromjid">' +
                    '<extension xmlns="urn:example:extension">' +
                        '<x xmlns="http://jabber.org/protocol/muc#user">' +
                            '<item jid="nested-jid" affiliation="nested-affiliation" role="nested-role"/>' +
                        '</x>' +
                    '</extension>' +
                    '<x xmlns="http://jabber.org/protocol/muc#user">' +
                        '<item jid="jid=attr" affiliation="affiliation-attr" role="role-attr"/>' +
                    '</x>' +
                '</presence>';
            const pres = new DOMParser().parseFromString(presStr, 'text/xml').documentElement;

            room.onPresence(pres);

            expect(emitterSpy).toHaveBeenCalledWith(
                XMPPEvents.MUC_MEMBER_JOINED,
                'fromjid',
                undefined, // nick
                'role-attr', // role
                jasmine.any(Boolean), // isHiddenDomain
                undefined, // statsID
                undefined,
                undefined,
                undefined,
                'jid=attr',
                undefined, // features
                0, // isReplaceParticipant
                undefined); // isSilent
            expect((room as any).members.fromjid.affiliation).toBe('affiliation-attr');
        });

        it('reads the muc user item when an extension holds a muc user element without an item', () => {
            const presStr = '' +
                '<presence to="tojid" from="fromjid">' +
                    '<extension xmlns="urn:example:extension">' +
                        '<x xmlns="http://jabber.org/protocol/muc#user"/>' +
                    '</extension>' +
                    '<x xmlns="http://jabber.org/protocol/muc#user">' +
                        '<item jid="jid=attr" affiliation="affiliation-attr" role="role-attr"/>' +
                    '</x>' +
                '</presence>';
            const pres = new DOMParser().parseFromString(presStr, 'text/xml').documentElement;

            room.onPresence(pres);

            expect(emitterSpy).toHaveBeenCalledWith(
                XMPPEvents.MUC_MEMBER_JOINED,
                'fromjid',
                undefined, // nick
                'role-attr', // role
                jasmine.any(Boolean), // isHiddenDomain
                undefined, // statsID
                undefined,
                undefined,
                undefined,
                'jid=attr',
                undefined, // features
                0, // isReplaceParticipant
                undefined); // isSilent
        });

        it('does not add a member when the muc user element is not a direct child of the presence', () => {
            const presStr = '' +
                '<presence to="tojid" from="fromjid">' +
                    '<extension xmlns="urn:example:extension">' +
                        '<x xmlns="http://jabber.org/protocol/muc#user">' +
                            '<item jid="nested-jid" affiliation="nested-affiliation" role="nested-role"/>' +
                        '</x>' +
                    '</extension>' +
                '</presence>';
            const pres = new DOMParser().parseFromString(presStr, 'text/xml').documentElement;

            room.onPresence(pres);

            const emittedEvents = emitterSpy.calls.allArgs().map((args: any[]) => args[0]);

            expect(emittedEvents).not.toContain(XMPPEvents.MUC_MEMBER_JOINED);
            expect((room as any).members.fromjid).toBeUndefined();
        });

        it('reads the last muc user element of the presence', () => {
            const presStr = '' +
                '<presence to="tojid" from="fromjid">' +
                    '<x xmlns="http://jabber.org/protocol/muc#user">' +
                        '<item jid="first-jid" affiliation="first-affiliation" role="first-role"/>' +
                    '</x>' +
                    '<x xmlns="http://jabber.org/protocol/muc#user">' +
                        '<item jid="jid=attr" affiliation="affiliation-attr" role="role-attr"/>' +
                    '</x>' +
                '</presence>';
            const pres = new DOMParser().parseFromString(presStr, 'text/xml').documentElement;

            room.onPresence(pres);

            expect(emitterSpy).toHaveBeenCalledWith(
                XMPPEvents.MUC_MEMBER_JOINED,
                'fromjid',
                undefined, // nick
                'role-attr', // role
                jasmine.any(Boolean), // isHiddenDomain
                undefined, // statsID
                undefined,
                undefined,
                undefined,
                'jid=attr',
                undefined, // features
                0, // isReplaceParticipant
                undefined); // isSilent
            expect((room as any).members.fromjid.affiliation).toBe('affiliation-attr');
        });

        describe('with a configured focus jid', () => {
            beforeEach(() => {
                const xmpp: IMockXMPP = {
                    moderator: new Moderator({
                        options: { focusUserJid: 'focus@auth.example.org' }
                    } as any),
                    options: {},
                    addListener: () => {} // eslint-disable-line no-empty-function
                };

                room = new ChatRoom(
                    {} as XmppConnection /* connection */,
                    'jid',
                    'password',
                    xmpp as any,
                    {} /* options */);
                emitterSpy = spyOn(room.eventEmitter, 'emit');
            });

            it('marks a member as the focus from the muc user item of the presence', () => {
                const presStr = '' +
                    '<presence to="tojid" from="fromjid">' +
                        '<x xmlns="http://jabber.org/protocol/muc#user">' +
                            '<item jid="focus@auth.example.org/focus" affiliation="owner" role="moderator"/>' +
                        '</x>' +
                    '</presence>';
                const pres = new DOMParser().parseFromString(presStr, 'text/xml').documentElement;

                room.onPresence(pres);

                expect(room.isFocus('fromjid')).toBe(true);
                expect(room.focusMucJid).toBe('fromjid');
            });

            it('does not mark a member as the focus from a muc user item inside an extension', () => {
                const presStr = '' +
                    '<presence to="tojid" from="fromjid">' +
                        '<extension xmlns="urn:example:extension">' +
                            '<x xmlns="http://jabber.org/protocol/muc#user">' +
                                '<item jid="focus@auth.example.org/focus" affiliation="owner" role="moderator"/>' +
                            '</x>' +
                        '</extension>' +
                        '<x xmlns="http://jabber.org/protocol/muc#user">' +
                            '<item jid="jid=attr" affiliation="affiliation-attr" role="role-attr"/>' +
                        '</x>' +
                    '</presence>';
                const pres = new DOMParser().parseFromString(presStr, 'text/xml').documentElement;

                room.onPresence(pres);

                expect(room.isFocus('fromjid')).toBe(false);
                expect(room.focusMucJid).toBeNull();
                expect(emitterSpy).toHaveBeenCalledWith(XMPPEvents.PRESENCE_RECEIVED, jasmine.objectContaining({
                    isFocus: false
                }));
            });
        });

        it('does not read flip_device from inside an extension', () => {
            const presStr = '' +
                '<presence to="tojid" from="fromjid">' +
                    '<extension xmlns="urn:example:extension">' +
                        '<flip_device />' +
                    '</extension>' +
                    '<x xmlns="http://jabber.org/protocol/muc#user">' +
                        '<item jid="jid=attr" affiliation="affiliation-attr" role="role-attr"/>' +
                    '</x>' +
                '</presence>';
            const pres = new DOMParser().parseFromString(presStr, 'text/xml').documentElement;

            room.onPresence(pres);

            expect(emitterSpy).toHaveBeenCalledWith(
                XMPPEvents.MUC_MEMBER_JOINED,
                'fromjid',
                undefined, // nick
                'role-attr', // role
                jasmine.any(Boolean), // isHiddenDomain
                undefined, // statsID
                undefined,
                undefined,
                undefined,
                'jid=attr',
                undefined, // features
                0, // isReplaceParticipant
                undefined); // isSilent
        });

        it('parses muc user replacing other user correctly', () => {
            const presStr = '' +
              '<presence to="tojid" from="fromjid">' +
                  '<x xmlns="http://jabber.org/protocol/muc#user">' +
                      '<item jid="jid=attr" affiliation="affiliation-attr" role="role-attr"/>' +
                  '</x>' +
                  '<flip_device />' +
              '</presence>';
            const pres = new DOMParser().parseFromString(presStr, 'text/xml').documentElement;

            room.onPresence(pres);
            expect(emitterSpy.calls.count()).toEqual(3);
            expect(emitterSpy.calls.argsFor(0)).toEqual([
                XMPPEvents.PRESENCE_RECEIVED,
                jasmine.any(Object)
            ]);
            expect(emitterSpy.calls.argsFor(1)).toEqual([
                XMPPEvents.MUC_JOIN_IN_PROGRESS
            ]);
            expect(emitterSpy).toHaveBeenCalledWith(
              XMPPEvents.MUC_MEMBER_JOINED,
              'fromjid',
              undefined, // nick
              'role-attr', // role
              jasmine.any(Boolean), // isHiddenDomain
              undefined, // statsID
              undefined,
              undefined,
              undefined,
              'jid=attr',
              undefined, // features
              1, // isReplaceParticipant
              undefined); // isSilent
        });

        it('parses identity correctly', () => {
            const presStr = '' +
                '<presence to="tojid" from="fromjid">' +
                    '<x xmlns=\'http://jabber.org/protocol/muc#user\'>' +
                        '<item jid=\'fulljid\'/>' +
                    '</x>' +
                    '<status>status-text</status>' +
                    '<identity>' +
                        '<user>' +
                            '<id>id-text</id>' +
                            '<name>name-text</name>' +
                            '<avatar>avatar-text</avatar>' +
                        '</user>' +
                        '<group>group-text</group>' +
                    '</identity>' +
                '</presence>';
            const pres = new DOMParser().parseFromString(presStr, 'text/xml').documentElement;

            const expectedIdentity = {
                user: {
                    id: 'id-text',
                    name: 'name-text',
                    avatar: 'avatar-text'
                },
                group: 'group-text'
            };

            room.onPresence(pres);
            expect(emitterSpy.calls.count()).toEqual(3);
            expect(emitterSpy.calls.argsFor(0)).toEqual([
                XMPPEvents.PRESENCE_RECEIVED,
                jasmine.any(Object)
            ]);
            expect(emitterSpy.calls.argsFor(1)).toEqual([
                XMPPEvents.MUC_JOIN_IN_PROGRESS
            ]);
            expect(emitterSpy.calls.argsFor(2)).toEqual([
                XMPPEvents.MUC_MEMBER_JOINED,
                'fromjid',
                undefined, // nick
                null, // role
                false, // isHiddenDomain
                undefined, // statsID
                'status-text',
                expectedIdentity,
                undefined,
                'fulljid',
                undefined, // features
                0, // isReplaceParticipant
                undefined // isSilent
            ]);
        });

        it('parses identity with all user fields including custom ones', () => {
            const presStr = '' +
                '<presence to="tojid" from="fromjid">' +
                    '<x xmlns=\'http://jabber.org/protocol/muc#user\'>' +
                        '<item jid=\'fulljid\'/>' +
                    '</x>' +
                    '<identity>' +
                        '<user>' +
                            '<id>google-oauth2|123456</id>' +
                            '<name>John Doe</name>' +
                            '<avatar>https://example.com/avatar.png</avatar>' +
                            '<email>john@example.com</email>' +
                            '<moderator>true</moderator>' +
                            '<customField>customValue</customField>' +
                        '</user>' +
                        '<group>engineering</group>' +
                    '</identity>' +
                '</presence>';
            const pres = new DOMParser().parseFromString(presStr, 'text/xml').documentElement;

            const expectedIdentity = {
                user: {
                    id: 'google-oauth2|123456',
                    name: 'John Doe',
                    avatar: 'https://example.com/avatar.png',
                    email: 'john@example.com',
                    moderator: 'true',
                    customField: 'customValue'
                },
                group: 'engineering'
            };

            room.onPresence(pres);
            expect(emitterSpy.calls.count()).toEqual(3);
            expect(emitterSpy.calls.argsFor(2)).toEqual([
                XMPPEvents.MUC_MEMBER_JOINED,
                'fromjid',
                undefined, // nick
                null, // role
                false, // isHiddenDomain
                undefined, // statsID
                undefined,
                expectedIdentity,
                undefined,
                'fulljid',
                undefined, // features
                0, // isReplaceParticipant
                undefined // isSilent
            ]);
        });

        it('parses identity with hidden-from-recorder when feature is enabled', () => {
            const xmpp: IMockXMPP = {
                moderator: new Moderator({
                    options: {}
                } as any),
                options: {},
                addListener: () => {} // eslint-disable-line no-empty-function
            };

            const roomWithFeature = new ChatRoom(
                {} as XmppConnection,
                'jid',
                'password',
                xmpp as any,
                { hiddenFromRecorderFeatureEnabled: true });
            const emitterSpyWithFeature = spyOn(roomWithFeature.eventEmitter, 'emit');

            const presStr = '' +
                '<presence to="tojid" from="fromjid">' +
                    '<x xmlns=\'http://jabber.org/protocol/muc#user\'>' +
                        '<item jid=\'fulljid\'/>' +
                    '</x>' +
                    '<identity>' +
                        '<user>' +
                            '<id>user-id</id>' +
                            '<name>User Name</name>' +
                            '<hidden-from-recorder>true</hidden-from-recorder>' +
                        '</user>' +
                    '</identity>' +
                '</presence>';
            const pres = new DOMParser().parseFromString(presStr, 'text/xml').documentElement;

            const expectedIdentity = {
                user: {
                    id: 'user-id',
                    name: 'User Name',
                    'hidden-from-recorder': 'true'
                }
            };

            roomWithFeature.onPresence(pres);
            expect(emitterSpyWithFeature.calls.argsFor(2)[7]).toEqual(expectedIdentity);
        });

        it('excludes hidden-from-recorder when feature is disabled', () => {
            const presStr = '' +
                '<presence to="tojid" from="fromjid">' +
                    '<x xmlns=\'http://jabber.org/protocol/muc#user\'>' +
                        '<item jid=\'fulljid\'/>' +
                    '</x>' +
                    '<identity>' +
                        '<user>' +
                            '<id>user-id</id>' +
                            '<name>User Name</name>' +
                            '<hidden-from-recorder>true</hidden-from-recorder>' +
                        '</user>' +
                    '</identity>' +
                '</presence>';
            const pres = new DOMParser().parseFromString(presStr, 'text/xml').documentElement;

            const expectedIdentity = {
                user: {
                    id: 'user-id',
                    name: 'User Name'
                }
            };

            room.onPresence(pres);
            expect(emitterSpy.calls.argsFor(2)[7]).toEqual(expectedIdentity);
        });

        it('parses identity with video-hidden-from-recorder when feature is enabled', () => {
            const xmpp: IMockXMPP = {
                moderator: new Moderator({
                    options: {}
                } as any),
                options: {},
                addListener: () => {} // eslint-disable-line no-empty-function
            };

            const roomWithFeature = new ChatRoom(
                {} as XmppConnection,
                'jid',
                'password',
                xmpp as any,
                { hiddenFromRecorderFeatureEnabled: true });
            const emitterSpyWithFeature = spyOn(roomWithFeature.eventEmitter, 'emit');

            const presStr = '' +
                '<presence to="tojid" from="fromjid">' +
                    '<x xmlns=\'http://jabber.org/protocol/muc#user\'>' +
                        '<item jid=\'fulljid\'/>' +
                    '</x>' +
                    '<identity>' +
                        '<user>' +
                            '<id>user-id</id>' +
                            '<name>User Name</name>' +
                            '<video-hidden-from-recorder>true</video-hidden-from-recorder>' +
                        '</user>' +
                    '</identity>' +
                '</presence>';
            const pres = new DOMParser().parseFromString(presStr, 'text/xml').documentElement;

            const expectedIdentity = {
                user: {
                    id: 'user-id',
                    name: 'User Name',
                    'video-hidden-from-recorder': 'true'
                }
            };

            roomWithFeature.onPresence(pres);
            expect(emitterSpyWithFeature.calls.argsFor(2)[7]).toEqual(expectedIdentity);
        });

        it('excludes video-hidden-from-recorder when feature is disabled', () => {
            const presStr = '' +
                '<presence to="tojid" from="fromjid">' +
                    '<x xmlns=\'http://jabber.org/protocol/muc#user\'>' +
                        '<item jid=\'fulljid\'/>' +
                    '</x>' +
                    '<identity>' +
                        '<user>' +
                            '<id>user-id</id>' +
                            '<name>User Name</name>' +
                            '<video-hidden-from-recorder>true</video-hidden-from-recorder>' +
                        '</user>' +
                    '</identity>' +
                '</presence>';
            const pres = new DOMParser().parseFromString(presStr, 'text/xml').documentElement;

            const expectedIdentity = {
                user: {
                    id: 'user-id',
                    name: 'User Name'
                }
            };

            room.onPresence(pres);
            expect(emitterSpy.calls.argsFor(2)[7]).toEqual(expectedIdentity);
        });

        it('parses bot correctly', () => {
            const expectedBotType = 'some_bot_type';
            const presStr = '' +
                '<presence to="tojid" from="fromjid">' +
                    '<x xmlns=\'http://jabber.org/protocol/muc#user\'>' +
                        '<item jid=\'fulljid\'/>' +
                    '</x>' +
                    '<status>status-text</status>' +
                    `<bot type="${expectedBotType}"/>` +
                '</presence>';
            const pres = new DOMParser().parseFromString(presStr, 'text/xml').documentElement;

            room.onPresence(pres);
            expect(emitterSpy.calls.count()).toEqual(3);
            expect(emitterSpy.calls.argsFor(0)).toEqual([
                XMPPEvents.PRESENCE_RECEIVED,
                jasmine.any(Object)
            ]);
            expect(emitterSpy.calls.argsFor(1)).toEqual([
                XMPPEvents.MUC_JOIN_IN_PROGRESS
            ]);
            expect(emitterSpy.calls.argsFor(2)).toEqual([
                XMPPEvents.MUC_MEMBER_JOINED,
                'fromjid',
                undefined, // nick
                null, // role
                false, // isHiddenDomain
                undefined, // statsID
                'status-text',
                undefined,
                expectedBotType,
                'fulljid',
                undefined, // features
                0, // isReplaceParticipant
                undefined // isSilent
            ]);
        });

    });

    describe('sendMessage', () => {
        let room: ChatRoom;
        let connectionSpy: jasmine.Spy;

        beforeEach(() => {
            const xmpp: IMockXMPP = {
                moderator: new Moderator({
                    options: {}
                } as any),
                options: {},
                addListener: () => {} // eslint-disable-line no-empty-function
            };

            room = new ChatRoom(
                // eslint-disable-next-line no-empty-function
                { send: () => {} } as any as XmppConnection /* connection */,
                'jid',
                'password',
                xmpp as any as XMPP,
                {} /* options */);
            connectionSpy = spyOn(room.connection, 'send');
        });
        it('sends a string msg with elementName body correctly', () => {
            room.sendMessage('string message', 'body');
            expect(connectionSpy.calls.argsFor(0).toString()).toBe(
                '<message to="jid" type="groupchat" xmlns="jabber:client">' +
                '<body>string message</body>' +
                '</message>');
        });
        it('sends a string msg with elementName json-message correctly', () => {
            room.sendMessage('string message', 'json-message');
            expect(connectionSpy.calls.argsFor(0).toString()).toBe(
                '<message to="jid" type="groupchat" xmlns="jabber:client">' +
                '<json-message xmlns="http://jitsi.org/jitmeet">string message</json-message>' +
                '</message>');
        });
        it('strips XML-invalid control characters from the message', () => {
            room.sendMessage('hello\u0002world', 'body');
            expect(connectionSpy.calls.argsFor(0).toString()).toBe(
                '<message to="jid" type="groupchat" xmlns="jabber:client">' +
                '<body>helloworld</body>' +
                '</message>');
        });
        it('preserves XML-valid whitespace characters in the message', () => {
            room.sendMessage('line1\tline2\nline3', 'body');
            expect(connectionSpy.calls.argsFor(0).toString()).toBe(
                '<message to="jid" type="groupchat" xmlns="jabber:client">' +
                '<body>line1\tline2\nline3</body>' +
                '</message>');
        });
        it('strips XML-invalid control characters from json-message stanzas', () => {
            room.sendMessage('{"text":"hello\u0002world"}', 'json-message');
            expect(connectionSpy.calls.argsFor(0).toString()).toBe(
                '<message to="jid" type="groupchat" xmlns="jabber:client">' +
                '<json-message xmlns="http://jitsi.org/jitmeet">{&quot;text&quot;:&quot;helloworld&quot;}</json-message>' +
                '</message>');
        });
        it('strips lone surrogates from the message', () => {
            room.sendMessage('hello\uD800world', 'body');
            expect(connectionSpy.calls.argsFor(0).toString()).toBe(
                '<message to="jid" type="groupchat" xmlns="jabber:client">' +
                '<body>helloworld</body>' +
                '</message>');
        });
        it('preserves astral characters (surrogate pairs) in the message', () => {
            room.sendMessage('hello😀world', 'body');
            expect(connectionSpy.calls.argsFor(0).toString()).toBe(
                '<message to="jid" type="groupchat" xmlns="jabber:client">' +
                '<body>hello😀world</body>' +
                '</message>');
        });
    });

    describe('sendPrivateMessage', () => {
        let room: ChatRoom;
        let connectionSpy: jasmine.Spy;

        beforeEach(() => {
            const xmpp: IMockXMPP = {
                moderator: new Moderator({
                    options: {}
                } as any),
                options: {},
                addListener: () => {} // eslint-disable-line no-empty-function
            };

            room = new ChatRoom(
                // eslint-disable-next-line no-empty-function
                { send: () => {} } as any as XmppConnection /* connection */,
                'jid',
                'password',
                xmpp as any as XMPP,
                {} /* options */);
            connectionSpy = spyOn(room.connection, 'send');
        });
        it('sends a string msg with elementName body correctly', () => {
            room.sendPrivateMessage('pid', 'string message', 'body');
            expect(connectionSpy.calls.argsFor(0).toString()).toBe(
                '<message to="jid/pid" type="chat" xmlns="jabber:client">' +
                '<body>string message</body>' +
                '</message>');
        });
        it('strips XML-invalid control characters from the message', () => {
            room.sendPrivateMessage('pid', 'hello\u0002world', 'body');
            expect(connectionSpy.calls.argsFor(0).toString()).toBe(
                '<message to="jid/pid" type="chat" xmlns="jabber:client">' +
                '<body>helloworld</body>' +
                '</message>');
        });
    });

    describe('setSubject', () => {
        let room: ChatRoom;
        let connectionSpy: jasmine.Spy;

        beforeEach(() => {
            const xmpp: IMockXMPP = {
                moderator: new Moderator({
                    options: {}
                } as any),
                options: {},
                addListener: () => {} // eslint-disable-line no-empty-function
            };

            room = new ChatRoom(
                // eslint-disable-next-line no-empty-function
                { send: () => {} } as any as XmppConnection /* connection */,
                'jid',
                'password',
                xmpp as any as XMPP,
                {} /* options */);
            connectionSpy = spyOn(room.connection, 'send');
        });
        it('sends the trimmed subject correctly', () => {
            room.setSubject('  Hello room  ');
            expect(connectionSpy.calls.argsFor(0).toString()).toBe(
                '<message to="jid" type="groupchat" xmlns="jabber:client">' +
                '<subject>Hello room</subject>' +
                '</message>');
        });
        it('strips XML-invalid control characters from the subject', () => {
            room.setSubject('hello\u0002world');
            expect(connectionSpy.calls.argsFor(0).toString()).toBe(
                '<message to="jid" type="groupchat" xmlns="jabber:client">' +
                '<subject>helloworld</subject>' +
                '</message>');
        });
        it('preserves XML-valid whitespace in the subject', () => {
            room.setSubject('line1\tline2\nline3');
            expect(connectionSpy.calls.argsFor(0).toString()).toBe(
                '<message to="jid" type="groupchat" xmlns="jabber:client">' +
                '<subject>line1\tline2\nline3</subject>' +
                '</message>');
        });
        it('does not resend an identical subject', () => {
            room.setSubject('Hello');
            room.setSubject('Hello');
            expect(connectionSpy.calls.count()).toBe(1);
        });
        it('does not resend a subject that only differs by invalid characters', () => {
            room.setSubject('hello\u0002world');
            room.setSubject('helloworld');
            expect(connectionSpy.calls.count()).toBe(1);
        });
    });

    describe('onMessage - reaction', () => {
        let room: ChatRoom;
        let emitterSpy: jasmine.Spy;

        beforeEach(() => {
            const xmpp: IMockXMPP = {
                moderator: new Moderator({
                    options: {}
                } as any),
                options: {},
                addListener: () => {} // eslint-disable-line no-empty-function
            };

            room = new ChatRoom(
                {} as XmppConnection /* connection */,
                'jid',
                'password',
                xmpp as any,
                {} /* options */);
            emitterSpy = spyOn(room.eventEmitter, 'emit');
        });

        it('parses reactions correctly', () => {
            const msgStr = '' +
                '<message to="jid" type="groupchat" xmlns="jabber:client">' +
                    '<reactions id="mdgId123" xmlns="urn:xmpp:reactions:0">' +
                        '<reaction>👍</reaction>' +
                    '</reactions>' +
                    '<store xmlns="urn:xmpp:hints"/>' +
                '</message>';
            const msg = new DOMParser().parseFromString(msgStr, 'text/xml').documentElement;

            room.onMessage(msg, 'fromjid');
            expect(emitterSpy.calls.count()).toEqual(1);
            expect(emitterSpy).toHaveBeenCalledWith(
                XMPPEvents.REACTION_RECEIVED,
                'fromjid',
                ['👍'],
                'mdgId123');
        });
        it('parses multiple reactions correctly', () => {
            const msgStr = '' +
                '<message to="jid" type="groupchat" xmlns="jabber:client">' +
                    '<reactions id="mdgId123" xmlns="urn:xmpp:reactions:0">' +
                        '<reaction>👍</reaction>' +
                        '<reaction>👎</reaction>' +
                    '</reactions>' +
                    '<store xmlns="urn:xmpp:hints"/>' +
                '</message>';
            const msg = new DOMParser().parseFromString(msgStr, 'text/xml').documentElement;

            room.onMessage(msg, 'fromjid');
            expect(emitterSpy.calls.count()).toEqual(1);
            expect(emitterSpy).toHaveBeenCalledWith(
                XMPPEvents.REACTION_RECEIVED,
                'fromjid',
                ['👍', '👎'],
                'mdgId123');
        });
        it('parses partially bogus reactions correctly', () => {
            const msgStr = '' +
                '<message to="jid" type="groupchat" xmlns="jabber:client">' +
                    '<reactions id="mdgId123" xmlns="urn:xmpp:reactions:0">' +
                        '<reaction>👍 foo bar baz</reaction>' +
                    '</reactions>' +
                    '<store xmlns="urn:xmpp:hints"/>' +
                '</message>';
            const msg = new DOMParser().parseFromString(msgStr, 'text/xml').documentElement;

            room.onMessage(msg, 'fromjid');
            expect(emitterSpy.calls.count()).toEqual(1);
            expect(emitterSpy).toHaveBeenCalledWith(
                XMPPEvents.REACTION_RECEIVED,
                'fromjid',
                ['👍'],
                'mdgId123');
        });
        it('parses bogus reactions correctly', () => {
            const msgStr = '' +
                '<message to="jid" type="groupchat" xmlns="jabber:client">' +
                    '<reactions id="mdgId123" xmlns="urn:xmpp:reactions:0">' +
                        '<reaction>foo bar baz</reaction>' +
                    '</reactions>' +
                    '<store xmlns="urn:xmpp:hints"/>' +
                '</message>';
            const msg = new DOMParser().parseFromString(msgStr, 'text/xml').documentElement;

            room.onMessage(msg, 'fromjid');
            expect(emitterSpy.calls.count()).toEqual(0);
        });
    });

    describe('sendReaction', () => {
        let room: ChatRoom;
        let connectionSpy: jasmine.Spy;

        beforeEach(() => {
            const xmpp: IMockXMPP = {
                moderator: new Moderator({
                    options: {}
                } as any),
                options: {},
                addListener: () => {} // eslint-disable-line no-empty-function
            };

            room = new ChatRoom(
                // eslint-disable-next-line no-empty-function
                { send: () => {} } as any as XmppConnection /* connection */,
                'jid',
                'password',
                xmpp as any as XMPP,
                {} /* options */);
            connectionSpy = spyOn(room.connection, 'send');
        });
        it('sends a valid emoji reaction message', () => {
            room.sendReaction('👍', 'mdgId123', 'participant1');
            expect(connectionSpy.calls.argsFor(0).toString()).toBe(
                '<message to="jid/participant1" type="chat" xmlns="jabber:client">' +
                '<reactions id="mdgId123" xmlns="urn:xmpp:reactions:0"><reaction>👍</reaction></reactions>' +
                '<store xmlns="urn:xmpp:hints"/></message>');
        });
        it('sends only valid emoji reaction message', () => {
            room.sendReaction('I like this 👍', 'mdgId123', 'participant1');
            expect(connectionSpy.calls.argsFor(0).toString()).toBe(
                '<message to="jid/participant1" type="chat" xmlns="jabber:client">' +
                '<reactions id="mdgId123" xmlns="urn:xmpp:reactions:0"><reaction>👍</reaction></reactions>' +
                '<store xmlns="urn:xmpp:hints"/></message>');
        });
        it('sends only the first valid emoji reaction message', () => {
            room.sendReaction('👍👎', 'mdgId123', 'participant1');
            expect(connectionSpy.calls.argsFor(0).toString()).toBe(
                '<message to="jid/participant1" type="chat" xmlns="jabber:client">' +
                '<reactions id="mdgId123" xmlns="urn:xmpp:reactions:0"><reaction>👍</reaction></reactions>' +
                '<store xmlns="urn:xmpp:hints"/></message>');
        });
        it('throws in case of invalid or no emoji', () => {
            expect(() => room.sendReaction('foo bar baz', 'mdgId123', 'participant1')).toThrowError(/Invalid reaction/);
        });
    });

    describe('onMessage - private messages with display-name extension', () => {
        let room;
        let emitterSpy;

        beforeEach(() => {
            const xmpp = {
                moderator: new Moderator({
                    options: {}
                }),
                options: {},
                addListener: () => {} // eslint-disable-line no-empty-function
            };

            room = new ChatRoom(
                {} /* connection */,
                'jid',
                'password',
                xmpp,
                {} /* options */);
            emitterSpy = spyOn(room.eventEmitter, 'emit');
        });

        it('parses private message with display-name extension correctly', () => {
            const msgStr = '' +
                '<message to="jid" from="fromjid" type="chat" id="msg123" xmlns="jabber:client">' +
                    '<body>Hello from visitor</body>' +
                    '<display-name xmlns="http://jitsi.org/protocol/display-name" source="visitor">Visitor Name</display-name>' +
                '</message>';
            const msg = new DOMParser().parseFromString(msgStr, 'text/xml').documentElement;

            // The visitors-relay component always delivers a relayed message with "from" set to the bare room JID.
            room.onMessage(msg, room.roomjid);
            expect(emitterSpy.calls.count()).toEqual(1);
            expect(emitterSpy).toHaveBeenCalledWith(
                XMPPEvents.PRIVATE_MESSAGE_RECEIVED,
                room.roomjid,
                'Hello from visitor',
                room.myroomjid,
                null, // stamp
                'msg123', // messageId
                'Visitor Name', // displayName
                true, // isVisitorMessage
                undefined, // originalFrom
                null); // replyToId
        });

        it('parses private message with display-name extension and addresses correctly', () => {
            const msgStr = '' +
                '<message to="jid" from="fromjid" type="chat" id="msg124" xmlns="jabber:client">' +
                    '<body>Hello with address</body>' +
                    '<display-name xmlns="http://jitsi.org/protocol/display-name" source="visitor">Visitor Name</display-name>' +
                    '<addresses xmlns="http://jabber.org/protocol/address">' +
                        '<address type="ofrom" jid="original@visitor.com"/>' +
                    '</addresses>' +
                '</message>';
            const msg = new DOMParser().parseFromString(msgStr, 'text/xml').documentElement;

            // The visitors-relay component always delivers a relayed message with "from" set to the bare room JID.
            room.onMessage(msg, room.roomjid);
            expect(emitterSpy.calls.count()).toEqual(1);
            expect(emitterSpy).toHaveBeenCalledWith(
                XMPPEvents.PRIVATE_MESSAGE_RECEIVED,
                room.roomjid,
                'Hello with address',
                room.myroomjid,
                null, // stamp
                'msg124', // messageId
                'Visitor Name', // displayName
                true, // isVisitorMessage
                'original@visitor.com', // originalFrom
                null); // replyToId
        });

        it('ignores a display-name/addresses extension on a private message that is not from the visitor relay', () => {
            // An ordinary, already-admitted MUC occupant's own <message type="chat"> stanza can still carry this
            // extension. The server always sets "from" to the sender's own full occupant JID for such a message
            // (never the bare room JID used by the visitor relay), so the extension must be ignored in that case,
            // even though its content looks identical to a genuine visitor message.
            const msgStr = '' +
                '<message to="jid" from="fromjid" type="chat" id="msg123b" xmlns="jabber:client">' +
                    '<body>Hello from a regular occupant</body>' +
                    '<display-name xmlns="http://jitsi.org/protocol/display-name" source="visitor">Another Participant</display-name>' +
                    '<addresses xmlns="http://jabber.org/protocol/address">' +
                        '<address type="ofrom" jid="original@visitor.com"/>' +
                    '</addresses>' +
                '</message>';
            const msg = new DOMParser().parseFromString(msgStr, 'text/xml').documentElement;

            room.onMessage(msg, `${room.roomjid}/regular-nick`);
            expect(emitterSpy.calls.count()).toEqual(1);
            expect(emitterSpy).toHaveBeenCalledWith(
                XMPPEvents.PRIVATE_MESSAGE_RECEIVED,
                `${room.roomjid}/regular-nick`,
                'Hello from a regular occupant',
                room.myroomjid,
                null, // stamp
                'msg123b', // messageId
                undefined, // displayName - extension must be ignored
                false, // isVisitorMessage
                undefined, // originalFrom - extension must be ignored
                null); // replyToId
        });

        it('parses private message without display-name extension correctly', () => {
            const msgStr = '' +
                '<message to="jid" from="fromjid" type="chat" id="msg125" xmlns="jabber:client">' +
                    '<body>Hello without display name</body>' +
                '</message>';
            const msg = new DOMParser().parseFromString(msgStr, 'text/xml').documentElement;

            room.onMessage(msg, 'fromjid');
            expect(emitterSpy.calls.count()).toEqual(1);
            expect(emitterSpy).toHaveBeenCalledWith(
                XMPPEvents.PRIVATE_MESSAGE_RECEIVED,
                'fromjid',
                'Hello without display name',
                room.myroomjid,
                null, // stamp
                'msg125', // messageId
                undefined, // displayName
                false, // isVisitorMessage
                undefined, // originalFrom
                null); // replyToId
        });
    });

    describe('onMessage - group messages with display-name extension', () => {
        let room;
        let emitterSpy;

        beforeEach(() => {
            const xmpp = {
                moderator: new Moderator({
                    options: {}
                }),
                options: {},
                addListener: () => {} // eslint-disable-line no-empty-function
            };

            room = new ChatRoom(
                {} /* connection */,
                'jid',
                'password',
                xmpp,
                {} /* options */);
            emitterSpy = spyOn(room.eventEmitter, 'emit');
        });

        it('parses group message with display-name extension correctly', () => {
            const msgStr = '' +
                '<message to="jid" from="fromjid" type="groupchat" id="msg126" xmlns="jabber:client">' +
                    '<body>Hello from visitor to group</body>' +
                    '<display-name xmlns="http://jitsi.org/protocol/display-name" source="visitor">Group Visitor</display-name>' +
                '</message>';
            const msg = new DOMParser().parseFromString(msgStr, 'text/xml').documentElement;

            // The visitors-relay component always delivers a relayed message with "from" set to the bare room JID.
            room.onMessage(msg, room.roomjid);
            expect(emitterSpy.calls.count()).toEqual(1);
            expect(emitterSpy).toHaveBeenCalledWith(
                XMPPEvents.MESSAGE_RECEIVED,
                room.roomjid,
                'Hello from visitor to group',
                room.myroomjid,
                null, // stamp
                'Group Visitor', // displayName from visitor
                true, // isVisitorMessage
                'msg126', // messageId
                undefined, // source (null for visitor messages)
                null); // replyToId
        });

        it('ignores a display-name extension on a group message that is not from the visitor relay', () => {
            // Same scenario as the private-message case, but as a groupchat message: an ordinary occupant's own
            // "from" always has a resource (their own nick), never the bare room JID, even when their stanza
            // carries a display-name extension claiming visitor status. isVisitorMessage must be false here, so
            // downstream consumers (jitsi-meet's chat middleware) fall back to the sender's real, tracked
            // participant name instead of the extension's value.
            const msgStr = '' +
                '<message to="jid" from="fromjid" type="groupchat" id="msg126b" xmlns="jabber:client">' +
                    '<body>Hello from a regular occupant to group</body>' +
                    '<display-name xmlns="http://jitsi.org/protocol/display-name" source="visitor">Another Participant</display-name>' +
                '</message>';
            const msg = new DOMParser().parseFromString(msgStr, 'text/xml').documentElement;

            room.onMessage(msg, `${room.roomjid}/regular-nick`);
            expect(emitterSpy.calls.count()).toEqual(1);
            expect(emitterSpy).toHaveBeenCalledWith(
                XMPPEvents.MESSAGE_RECEIVED,
                `${room.roomjid}/regular-nick`,
                'Hello from a regular occupant to group',
                room.myroomjid,
                null, // stamp
                'Another Participant', // displayName is still parsed out of the stanza for logging purposes...
                false, // ...but isVisitorMessage is false, which is what consumers must key off of
                'msg126b', // messageId
                'visitor', // source - the raw, untrusted attribute value, not treated as the trusted visitor source
                null); // replyToId
        });

        it('parses group message with display-name extension source=token correctly', () => {
            const msgStr = '' +
                '<message to="jid" from="fromjid" type="groupchat" id="msg127" xmlns="jabber:client">' +
                    '<body>Hello from token user</body>' +
                    '<display-name xmlns="http://jitsi.org/protocol/display-name" source="token">Token User</display-name>' +
                '</message>';
            const msg = new DOMParser().parseFromString(msgStr, 'text/xml').documentElement;

            room.onMessage(msg, 'fromjid');
            expect(emitterSpy.calls.count()).toEqual(1);
            expect(emitterSpy).toHaveBeenCalledWith(
                XMPPEvents.MESSAGE_RECEIVED,
                'fromjid',
                'Hello from token user',
                room.myroomjid,
                null, // stamp
                'Token User', // displayName
                false, // isVisitorMessage
                'msg127', // messageId
                'token', // source
                null); // replyToId
        });

        it('parses group message with display-name extension source=guest correctly', () => {
            const msgStr = '' +
                '<message to="jid" from="fromjid" type="groupchat" id="msg127b" xmlns="jabber:client">' +
                    '<body>Hello from guest user</body>' +
                    '<display-name xmlns="http://jitsi.org/protocol/display-name" source="guest">Guest User</display-name>' +
                '</message>';
            const msg = new DOMParser().parseFromString(msgStr, 'text/xml').documentElement;

            room.onMessage(msg, 'fromjid');
            expect(emitterSpy.calls.count()).toEqual(1);
            expect(emitterSpy).toHaveBeenCalledWith(
                XMPPEvents.MESSAGE_RECEIVED,
                'fromjid',
                'Hello from guest user',
                room.myroomjid,
                null, // stamp
                'Guest User', // displayName
                false, // isVisitorMessage
                'msg127b', // messageId
                'guest', // source
                null); // replyToId
        });

        it('parses group message with display-name extension from non-visitor correctly', () => {
            const msgStr = '' +
                '<message to="jid" from="fromjid" type="groupchat" id="msg127c" xmlns="jabber:client">' +
                    '<body>Hello from regular user</body>' +
                    '<display-name xmlns="http://jitsi.org/protocol/display-name" source="jitsi-meet">Regular User</display-name>' +
                '</message>';
            const msg = new DOMParser().parseFromString(msgStr, 'text/xml').documentElement;

            room.onMessage(msg, 'fromjid');
            expect(emitterSpy.calls.count()).toEqual(1);
            expect(emitterSpy).toHaveBeenCalledWith(
                XMPPEvents.MESSAGE_RECEIVED,
                'fromjid',
                'Hello from regular user',
                room.myroomjid,
                null, // stamp
                'Regular User', // displayName
                false, // isVisitorMessage
                'msg127c', // messageId
                'jitsi-meet', // source
                null); // replyToId
        });

        it('parses group message without display-name extension correctly', () => {
            const msgStr = '' +
                '<message to="jid" from="fromjid" type="groupchat" id="msg128" xmlns="jabber:client">' +
                    '<body>Hello without display name extension</body>' +
                '</message>';
            const msg = new DOMParser().parseFromString(msgStr, 'text/xml').documentElement;

            room.onMessage(msg, 'fromjid');
            expect(emitterSpy.calls.count()).toEqual(1);
            expect(emitterSpy).toHaveBeenCalledWith(
                XMPPEvents.MESSAGE_RECEIVED,
                'fromjid',
                'Hello without display name extension',
                room.myroomjid,
                null, // stamp
                undefined, // displayName
                false, // isVisitorMessage
                'msg128', // messageId
                undefined, // source (undefined when no display-name element)
                null); // replyToId
        });
        it('parses group message with XEP-0461 reply element correctly', () => {
        const msgStr = '' +
            '<message to="jid" from="fromjid" type="groupchat" id="msg-reply-1" xmlns="jabber:client">' +
                '<body>That is a great point!</body>' +
                '<reply to="msg-123" xmlns="urn:xmpp:reply:0"/>' +
            '</message>';
        const msg = new DOMParser().parseFromString(msgStr, 'text/xml').documentElement;

        room.onMessage(msg, 'fromjid');
        expect(emitterSpy.calls.count()).toEqual(1);
        expect(emitterSpy).toHaveBeenCalledWith(
            XMPPEvents.MESSAGE_RECEIVED,
            'fromjid',
            'That is a great point!',
            room.myroomjid,
            null,        // stamp
            undefined,   // displayName
            false,       // isVisitorMessage
            'msg-reply-1', // messageId
            undefined,   // source
            'msg-123');  // replyToId ← this is what we are testing
        });

        it('parses group message without reply element and passes null replyToId', () => {
            const msgStr = '' +
                '<message to="jid" from="fromjid" type="groupchat" id="msg-reply-2" xmlns="jabber:client">' +
                    '<body>Hello everyone</body>' +
                '</message>';
            const msg = new DOMParser().parseFromString(msgStr, 'text/xml').documentElement;

            room.onMessage(msg, 'fromjid');
            expect(emitterSpy.calls.count()).toEqual(1);
            expect(emitterSpy).toHaveBeenCalledWith(
                XMPPEvents.MESSAGE_RECEIVED,
                'fromjid',
                'Hello everyone',
                room.myroomjid,
                null,        // stamp
                undefined,   // displayName
                false,       // isVisitorMessage
                'msg-reply-2', // messageId
                undefined,   // source
                null);       // replyToId ← null when no reply element
        });

        it('ignores reply element with wrong namespace', () => {
            // This test proves the namespace fix is necessary.
            // Without the fix, this incorrectly returns 'msg-123'.
            // With the fix, it correctly returns null.
            const msgStr = '' +
                '<message to="jid" from="fromjid" type="groupchat" id="msg-reply-3" xmlns="jabber:client">' +
                    '<body>Hello everyone</body>' +
                    '<reply to="msg-123" xmlns="urn:xmpp:some-other-extension:0"/>' +
                '</message>';
            const msg = new DOMParser().parseFromString(msgStr, 'text/xml').documentElement;

            room.onMessage(msg, 'fromjid');
            expect(emitterSpy.calls.count()).toEqual(1);
            expect(emitterSpy).toHaveBeenCalledWith(
                XMPPEvents.MESSAGE_RECEIVED,
                'fromjid',
                'Hello everyone',
                room.myroomjid,
                null,        // stamp
                undefined,   // displayName
                false,       // isVisitorMessage
                'msg-reply-3', // messageId
                undefined,   // source
                null);       // replyToId ← null because namespace is wrong
        });

        it('parses group message with reply element but no to attribute', () => {
            const msgStr = '' +
                '<message to="jid" from="fromjid" type="groupchat" id="msg-reply-4" xmlns="jabber:client">' +
                    '<body>Hello everyone</body>' +
                    '<reply xmlns="urn:xmpp:reply:0"/>' +
                '</message>';
            const msg = new DOMParser().parseFromString(msgStr, 'text/xml').documentElement;

            room.onMessage(msg, 'fromjid');
            expect(emitterSpy.calls.count()).toEqual(1);
            expect(emitterSpy).toHaveBeenCalledWith(
                XMPPEvents.MESSAGE_RECEIVED,
                'fromjid',
                'Hello everyone',
                room.myroomjid,
                null,        // stamp
                undefined,   // displayName
                false,       // isVisitorMessage
                'msg-reply-4', // messageId
                undefined,   // source
                null);       // replyToId ← null when no 'to' attribute
        });
    });

    describe('onPresenceError - breakout room', () => {
        let room: ChatRoom;
        let emitterSpy: jasmine.Spy;
        const MAIN_ROOM_JID = 'mainroom@muc.example.com';
        const BREAKOUT_OCCUPANT_JID = 'breakoutroom@breakout.example.com/me';

        // A breakout MUC refusing our (re)join presence: from is our own occupant JID,
        // error is a generic <not-allowed/>. This is what a reconnecting client gets when
        // its session is no longer a member of the breakout.
        const notAllowedPresence = (from: string) => {
            const presStr = '' +
                `<presence to="user@example.com/res" from="${from}" type="error">` +
                    '<error type="cancel">' +
                        '<not-allowed xmlns="urn:ietf:params:xml:ns:xmpp-stanzas"/>' +
                    '</error>' +
                '</presence>';

            return new DOMParser().parseFromString(presStr, 'text/xml').documentElement;
        };

        beforeEach(() => {
            const xmpp: IMockXMPP = {
                moderator: new Moderator({
                    options: {}
                } as any),
                options: { hosts: {} },
                addListener: () => {} // eslint-disable-line no-empty-function
            };

            room = new ChatRoom(
                {} as XmppConnection /* connection */,
                'breakoutroom@breakout.example.com',
                'password',
                xmpp as any,
                {} /* options */);
            room.myroomjid = BREAKOUT_OCCUPANT_JID;
            emitterSpy = spyOn(room.eventEmitter, 'emit');
        });

        it('routes a breakout not-allowed back to the main room instead of failing the conference', () => {
            room.getBreakoutRooms()._setIsBreakoutRoom(true);
            room.getBreakoutRooms()._setMainRoomJid(MAIN_ROOM_JID);

            room.onPresenceError(notAllowedPresence(BREAKOUT_OCCUPANT_JID), BREAKOUT_OCCUPANT_JID);

            // The user should be moved back to the main meeting...
            expect(emitterSpy).toHaveBeenCalledWith(
                XMPPEvents.BREAKOUT_ROOMS_MOVE_TO_ROOM, MAIN_ROOM_JID);

            // ...and NOT shown a hard "you do not have permission" failure.
            expect(emitterSpy).not.toHaveBeenCalledWith(
                XMPPEvents.ROOM_CONNECT_NOT_ALLOWED_ERROR, jasmine.anything(), jasmine.anything());
        });

        it('still raises not-allowed for a non-breakout room', () => {
            room.getBreakoutRooms()._setIsBreakoutRoom(false);

            room.onPresenceError(notAllowedPresence(BREAKOUT_OCCUPANT_JID), BREAKOUT_OCCUPANT_JID);

            expect(emitterSpy).toHaveBeenCalledWith(
                XMPPEvents.ROOM_CONNECT_NOT_ALLOWED_ERROR, jasmine.anything(), jasmine.anything());
            expect(emitterSpy).not.toHaveBeenCalledWith(
                XMPPEvents.BREAKOUT_ROOMS_MOVE_TO_ROOM, jasmine.anything());
        });
    });

    describe('onPresenceError - room time limit', () => {
        const ROOM_JID = 'someroom@muc.example.com';
        const OCCUPANT_JID = `${ROOM_JID}/me`;
        let room: ChatRoom;
        let emitterSpy: jasmine.Spy;

        // What mod_time_restricted replies with once the room hit its configured
        // limit: our join presence bounced with a plain 'cancel'/<resource-constraint/>,
        // no <text/>.
        const resourceConstraintPresence = () => {
            const presStr = ''
                + `<presence to="user@example.com/res" from="${OCCUPANT_JID}" type="error">`
                    + '<error type="cancel" by="muc.example.com">'
                        + '<resource-constraint xmlns="urn:ietf:params:xml:ns:xmpp-stanzas"/>'
                    + '</error>'
                + '</presence>';

            return new DOMParser().parseFromString(presStr, 'text/xml').documentElement;
        };

        beforeEach(() => {
            const xmpp: IMockXMPP = {
                moderator: new Moderator({
                    options: {}
                } as any),
                options: { hosts: {} },
                addListener: () => {} // eslint-disable-line no-empty-function
            };

            room = new ChatRoom(
                {} as XmppConnection /* connection */,
                ROOM_JID,
                'password',
                xmpp as any,
                {} /* options */);
            room.myroomjid = OCCUPANT_JID;
            emitterSpy = spyOn(room.eventEmitter, 'emit');
        });

        it('emits ROOM_TIME_LIMIT_ERROR instead of a generic connect error', () => {
            room.onPresenceError(resourceConstraintPresence(), OCCUPANT_JID);

            expect(emitterSpy).toHaveBeenCalledWith(XMPPEvents.ROOM_TIME_LIMIT_ERROR);
            expect(emitterSpy).not.toHaveBeenCalledWith(XMPPEvents.ROOM_CONNECT_ERROR);
        });
    });

    describe('onPresenceError - resource constraint wait', () => {
        const ROOM_JID = 'someroom@muc.example.com';
        const OCCUPANT_JID = `${ROOM_JID}/me`;
        let room: ChatRoom;
        let emitterSpy: jasmine.Spy;
        let joinSpy: jasmine.Spy;

        const waitResourceConstraintPresence = () => {
            const presStr = ''
                + `<presence to="user@example.com/res" from="${OCCUPANT_JID}" type="error">`
                    + '<error type="wait" by="muc.example.com">'
                        + '<resource-constraint xmlns="urn:ietf:params:xml:ns:xmpp-stanzas"/>'
                        + '<text xmlns="urn:ietf:params:xml:ns:xmpp-stanzas">Join queue is full</text>'
                    + '</error>'
                + '</presence>';

            return new DOMParser().parseFromString(presStr, 'text/xml').documentElement;
        };

        beforeEach(() => {
            jasmine.clock().install();
            const xmpp = {
                moderator: new Moderator({
                    options: {}
                } as any),
                options: { hosts: {} },
                addListener: () => {}, // eslint-disable-line no-empty-function
                removeListener: () => {} // eslint-disable-line no-empty-function
            };
            const connection = {
                emuc: {
                    doLeave: () => {} // eslint-disable-line no-empty-function
                }
            };

            room = new ChatRoom(
                connection as unknown as XmppConnection,
                ROOM_JID,
                'password',
                xmpp as any,
                {} /* options */);
            room.myroomjid = OCCUPANT_JID;
            emitterSpy = spyOn(room.eventEmitter, 'emit');
            joinSpy = spyOn(room, 'join');
        });

        afterEach(() => {
            jasmine.clock().uninstall();
        });

        it('retries join up to 8 times with backoff capped at 30s and then emits ROOM_CONNECT_ERROR', () => {
            spyOn(Math, 'random').and.returnValue(0.9999);

            for (let i = 1; i <= 8; i++) {
                room.onPresenceError(waitResourceConstraintPresence(), OCCUPANT_JID);
                expect(emitterSpy).not.toHaveBeenCalled();

                jasmine.clock().tick(30000);
                expect(joinSpy).toHaveBeenCalledTimes(i);
                expect(joinSpy).toHaveBeenCalledWith('password', false);
            }

            // 9th error exhausts retries and surfaces ROOM_CONNECT_ERROR.
            room.onPresenceError(waitResourceConstraintPresence(), OCCUPANT_JID);
            jasmine.clock().tick(30000);

            expect(joinSpy).toHaveBeenCalledTimes(8);
            expect(emitterSpy).toHaveBeenCalledWith(XMPPEvents.ROOM_CONNECT_ERROR);
            expect(emitterSpy).not.toHaveBeenCalledWith(XMPPEvents.ROOM_TIME_LIMIT_ERROR);
        });

        it('cancels a pending retry if leave is called', () => {
            room.onPresenceError(waitResourceConstraintPresence(), OCCUPANT_JID);
            room.leave();

            jasmine.clock().tick(30000);

            expect(joinSpy).not.toHaveBeenCalled();
            expect(emitterSpy).not.toHaveBeenCalled();
        });
    });

    describe('onMessage - json-message sender identity', () => {
        const ROOM_JID = 'someroom@muc.example.com';
        const OCCUPANT_JID = `${ROOM_JID}/abc123`;
        let room: ChatRoom;
        let emitterSpy: jasmine.Spy;

        // The payload mod_time_restricted broadcasts. Any json-message would do
        // here — what is under test is the identity the room reports for the
        // sender, which is the only thing consumers can use to tell a
        // server-originated message from a participant's.
        const jsonMessage = (from: string, delayed = false) => {
            const msgStr = ''
                + `<message to="user@example.com/res" from="${from}" xmlns="jabber:client">`
                    + '<json-message xmlns="http://jitsi.org/jitmeet">'
                        + '{"type":"time_restricted","durationSeconds":300,"elapsedSeconds":0}'
                    + '</json-message>'
                    + (delayed
                        ? '<delay xmlns="urn:xmpp:delay" stamp="2026-01-01T00:00:00Z"/>'
                        : '')
                + '</message>';

            return new DOMParser().parseFromString(msgStr, 'text/xml').documentElement;
        };

        beforeEach(() => {
            const xmpp = {
                moderator: new Moderator({
                    options: {}
                } as any),
                options: { hosts: {} },
                addListener: () => {}, // eslint-disable-line no-empty-function
                tryParseJSONAndVerify: XMPP.prototype.tryParseJSONAndVerify
            };

            room = new ChatRoom(
                {} as XmppConnection /* connection */,
                ROOM_JID,
                'password',
                xmpp as any,
                {} /* options */);
            room.myroomjid = OCCUPANT_JID;
            emitterSpy = spyOn(room.eventEmitter, 'emit');
        });

        it('reports the bare room JID for a message the server sent as the room', () => {
            room.onMessage(jsonMessage(ROOM_JID), ROOM_JID);

            expect(emitterSpy).toHaveBeenCalledWith(
                XMPPEvents.JSON_MESSAGE_RECEIVED,
                ROOM_JID,
                jasmine.objectContaining({ type: 'time_restricted' }),
                false);

            // A bare JID has no resource, which is what makes the downstream
            // endpoint id null. Consumers of NON_PARTICIPANT_MESSAGE_RECEIVED
            // rely on that to accept server-originated messages only.
            expect(Strophe.getResourceFromJid(ROOM_JID)).toBeNull();
        });

        it('keeps the occupant nick in the from of a message an occupant sent', () => {
            // The MUC stamps from as room@host/nick on everything it reflects; a
            // client cannot assert a bare room JID. So a participant trying to
            // forge the same payload always arrives with a resource, and the
            // endpoint id derived from it is non-null.
            room.onMessage(jsonMessage(OCCUPANT_JID), OCCUPANT_JID);

            expect(emitterSpy).toHaveBeenCalledWith(
                XMPPEvents.JSON_MESSAGE_RECEIVED,
                OCCUPANT_JID,
                jasmine.objectContaining({ type: 'time_restricted' }),
                false);

            expect(Strophe.getResourceFromJid(OCCUPANT_JID)).toEqual('abc123');
        });

        it('drops a delayed json-message so room history cannot replay one', () => {
            room.onMessage(jsonMessage(ROOM_JID, true /* delayed */), ROOM_JID);

            expect(emitterSpy).not.toHaveBeenCalledWith(
                XMPPEvents.JSON_MESSAGE_RECEIVED,
                jasmine.anything(),
                jasmine.anything(),
                jasmine.anything());
        });
    });

    describe('onMessage - mediated invite', () => {
        const ROOM_JID = 'someroom@muc.example.com';
        const INVITER_JID = `${ROOM_JID}/inviter1`;
        let room: ChatRoom;
        let emitterSpy: jasmine.Spy;

        const inviteMessage = (from: string, extra = '') => {
            const msgStr = ''
                + `<message to="user@example.com/res" from="${from}" xmlns="jabber:client">`
                    + '<body>You are invited</body>'
                    + extra
                    + '<x xmlns="http://jabber.org/protocol/muc#user">'
                        + `<invite from="${INVITER_JID}"><reason/></invite>`
                        + '<password>secret</password>'
                    + '</x>'
                + '</message>';

            return new DOMParser().parseFromString(msgStr, 'text/xml').documentElement;
        };

        beforeEach(() => {
            const xmpp = {
                moderator: new Moderator({
                    options: {}
                } as any),
                options: { hosts: {} },
                addListener: () => {}, // eslint-disable-line no-empty-function
                tryParseJSONAndVerify: XMPP.prototype.tryParseJSONAndVerify
            };

            room = new ChatRoom(
                {} as XmppConnection /* connection */,
                ROOM_JID,
                'password',
                xmpp as any,
                {} /* options */);
            room.myroomjid = `${ROOM_JID}/abc123`;
            emitterSpy = spyOn(room.eventEmitter, 'emit');
        });

        it('emits INVITE_MESSAGE_RECEIVED for an invite from the room', () => {
            room.onMessage(inviteMessage(ROOM_JID), ROOM_JID);

            expect(emitterSpy.calls.count()).toEqual(1);
            expect(emitterSpy).toHaveBeenCalledWith(
                XMPPEvents.INVITE_MESSAGE_RECEIVED,
                ROOM_JID,
                INVITER_JID,
                'You are invited',
                'secret');
        });

        const expectOnlyInvite = () => {
            expect(emitterSpy.calls.count()).toEqual(1);
            expect(emitterSpy).toHaveBeenCalledWith(
                XMPPEvents.INVITE_MESSAGE_RECEIVED,
                ROOM_JID,
                INVITER_JID,
                'You are invited',
                'secret');
        };

        it('handles only the invite in a message that also has a subject and a json-message', () => {
            const extra = ''
                + '<subject>Another subject</subject>'
                + '<json-message xmlns="http://jitsi.org/jitmeet">'
                    + '{"type":"time_restricted","durationSeconds":60,"elapsedSeconds":0}'
                + '</json-message>';

            room.subject = 'Room subject';
            room.onMessage(inviteMessage(ROOM_JID, extra), ROOM_JID);

            expectOnlyInvite();
            expect(room.subject).toEqual('Room subject');
        });

        it('handles only the invite in a message that also has a moderation element', () => {
            const extra = ''
                + '<apply-to xmlns="urn:xmpp:fasten:0" id="some-message-id">'
                    + '<moderated xmlns="urn:xmpp:message-moderate:1">'
                        + '<retract xmlns="urn:xmpp:message-retract:1"/>'
                    + '</moderated>'
                + '</apply-to>';

            room.onMessage(inviteMessage(ROOM_JID, extra), ROOM_JID);

            expectOnlyInvite();
        });

        it('handles only the invite in a message that also has reactions', () => {
            const extra = ''
                + '<reactions xmlns="urn:xmpp:reactions:0" id="some-message-id">'
                    + '<reaction>👍</reaction>'
                + '</reactions>';

            room.onMessage(inviteMessage(ROOM_JID, extra), ROOM_JID);

            expectOnlyInvite();
        });

        it('does not treat an invite from an occupant as an invite', () => {
            room.onMessage(inviteMessage(INVITER_JID), INVITER_JID);

            expect(emitterSpy).not.toHaveBeenCalledWith(
                XMPPEvents.INVITE_MESSAGE_RECEIVED,
                jasmine.anything(),
                jasmine.anything(),
                jasmine.anything(),
                jasmine.anything());
        });
    });

    describe('onMessage - subject', () => {
        const ROOM_JID = 'someroom@muc.example.com';
        const SETTER_JID = `${ROOM_JID}/setter1`;
        const OCCUPANT_JID = `${ROOM_JID}/occupant1`;
        let room: ChatRoom;
        let emitterSpy: jasmine.Spy;

        const subjectMessage = (from: string, type: string, extra = '') => {
            const msgStr = ''
                + `<message to="user@example.com/res" from="${from}" type="${type}" xmlns="jabber:client">`
                    + '<subject>New subject</subject>'
                    + extra
                + '</message>';

            return new DOMParser().parseFromString(msgStr, 'text/xml').documentElement;
        };

        const expectSubjectUnchanged = () => {
            expect(room.subject).toEqual('Room subject');
            expect(emitterSpy).not.toHaveBeenCalledWith(XMPPEvents.SUBJECT_CHANGED, jasmine.anything());
        };

        beforeEach(() => {
            const xmpp = {
                moderator: new Moderator({
                    options: {}
                } as any),
                options: { hosts: {} },
                addListener: () => {}, // eslint-disable-line no-empty-function
                tryParseJSONAndVerify: XMPP.prototype.tryParseJSONAndVerify
            };

            room = new ChatRoom(
                {} as XmppConnection /* connection */,
                ROOM_JID,
                'password',
                xmpp as any,
                {} /* options */);
            room.myroomjid = `${ROOM_JID}/abc123`;
            room.subject = 'Room subject';
            emitterSpy = spyOn(room.eventEmitter, 'emit');
        });

        it('changes the subject on a subject-only groupchat message from the room', () => {
            room.onMessage(subjectMessage(ROOM_JID, 'groupchat'), ROOM_JID);

            expect(room.subject).toEqual('New subject');
            expect(emitterSpy).toHaveBeenCalledWith(XMPPEvents.SUBJECT_CHANGED, 'New subject');
        });

        it('changes the subject on a subject-only groupchat message from the occupant that set it', () => {
            room.onMessage(subjectMessage(SETTER_JID, 'groupchat'), SETTER_JID);

            expect(room.subject).toEqual('New subject');
            expect(emitterSpy).toHaveBeenCalledWith(XMPPEvents.SUBJECT_CHANGED, 'New subject');
        });

        it('clears the subject on an empty subject-only groupchat message', () => {
            const msg = new DOMParser().parseFromString(''
                + `<message to="user@example.com/res" from="${SETTER_JID}" type="groupchat" xmlns="jabber:client">`
                    + '<subject/>'
                + '</message>', 'text/xml').documentElement;

            room.onMessage(msg, SETTER_JID);

            expect(room.subject).toEqual('');
            expect(emitterSpy).toHaveBeenCalledWith(XMPPEvents.SUBJECT_CHANGED, '');
        });

        it('does not change the subject on a groupchat message that has a thread', () => {
            room.onMessage(subjectMessage(OCCUPANT_JID, 'groupchat', '<thread>t1</thread>'), OCCUPANT_JID);

            expectSubjectUnchanged();
        });

        it('does not change the subject on a groupchat message that has a body', () => {
            room.onMessage(subjectMessage(OCCUPANT_JID, 'groupchat', '<body>hello</body>'), OCCUPANT_JID);

            expectSubjectUnchanged();
        });

        it('does not change the subject on a private message', () => {
            room.onMessage(subjectMessage(OCCUPANT_JID, 'chat'), OCCUPANT_JID);

            expectSubjectUnchanged();
        });

        it('does not change the subject on a message with no type', () => {
            const msg = subjectMessage(OCCUPANT_JID, 'normal');

            msg.removeAttribute('type');
            room.onMessage(msg, OCCUPANT_JID);

            expectSubjectUnchanged();
        });

        describe('element namespaces', () => {
            const groupchat = (from: string, children: string) => new DOMParser().parseFromString(''
                + `<message to="user@example.com/res" from="${from}" type="groupchat" xmlns="jabber:client">`
                    + children
                + '</message>', 'text/xml').documentElement;

            it('does not change the subject on a <subject> in another namespace', () => {
                room.onMessage(groupchat(OCCUPANT_JID, '<subject xmlns="urn:example:other">Other</subject>'),
                    OCCUPANT_JID);

                expectSubjectUnchanged();
            });

            it('does not change the subject on a prefixed <subject> in another namespace', () => {
                room.onMessage(
                    groupchat(OCCUPANT_JID, '<o:subject xmlns:o="urn:example:other">Other</o:subject>'),
                    OCCUPANT_JID);

                expectSubjectUnchanged();
            });

            it('changes the subject on a <subject> with the message namespace given explicitly', () => {
                room.onMessage(groupchat(SETTER_JID, '<subject xmlns="jabber:client">New subject</subject>'),
                    SETTER_JID);

                expect(room.subject).toEqual('New subject');
                expect(emitterSpy).toHaveBeenCalledWith(XMPPEvents.SUBJECT_CHANGED, 'New subject');
            });

            it('reads the <subject> in the message namespace next to one in another namespace', () => {
                room.onMessage(groupchat(SETTER_JID, ''
                    + '<subject xmlns="urn:example:other">Other</subject>'
                    + '<subject>New subject</subject>'), SETTER_JID);

                expect(room.subject).toEqual('New subject');
                expect(emitterSpy).toHaveBeenCalledWith(XMPPEvents.SUBJECT_CHANGED, 'New subject');
            });

            it('changes the subject when the <body> and <thread> are in another namespace', () => {
                room.onMessage(groupchat(SETTER_JID, ''
                    + '<subject>New subject</subject>'
                    + '<body xmlns="urn:example:other">hello</body>'
                    + '<thread xmlns="urn:example:other">t1</thread>'), SETTER_JID);

                expect(room.subject).toEqual('New subject');
                expect(emitterSpy).toHaveBeenCalledWith(XMPPEvents.SUBJECT_CHANGED, 'New subject');
            });
        });
    });

    describe('onPresenceUnavailable', () => {
        const ROOM_JID = 'someroom@muc.example.com';
        const MY_JID = `${ROOM_JID}/abc123`;
        const OTHER_JID = `${ROOM_JID}/other1`;
        const MUC_USER = 'http://jabber.org/protocol/muc#user';

        // An element in another namespace with an attribute that has the local name xmlns and the muc#user value.
        const OTHER_NS_X = `<x xmlns="urn:x" xmlns:q="urn:q" q:xmlns="${MUC_USER}">`;

        let room: ChatRoom;
        let emitterSpy: jasmine.Spy;
        let doLeave: jasmine.Spy;

        const presence = (from: string, content: string) => new DOMParser().parseFromString(''
            + `<presence to="user@example.com/res" from="${from}" type="unavailable" xmlns="jabber:client">`
                + content
            + '</presence>', 'text/xml').documentElement;

        const emittedEvents = () => emitterSpy.calls.allArgs().map(args => args[0]);

        beforeEach(() => {
            const xmpp = {
                moderator: new Moderator({
                    options: {}
                } as any),
                options: {},
                addListener: () => {} // eslint-disable-line no-empty-function
            };

            doLeave = jasmine.createSpy('doLeave');
            room = new ChatRoom(
                { emuc: { doLeave } } as unknown as XmppConnection,
                ROOM_JID,
                'password',
                xmpp as any,
                {} /* options */);
            room.myroomjid = MY_JID;
            emitterSpy = spyOn(room.eventEmitter, 'emit');
        });

        it('handles the kick of the local participant', () => {
            room.onPresenceUnavailable(presence(MY_JID, ''
                + `<x xmlns="${MUC_USER}">`
                    + '<item affiliation="none" role="none"><actor nick="Moderator"/><reason>Bye</reason></item>'
                    + '<status code="110"/><status code="307"/>'
                + '</x>'), MY_JID);

            expect(emitterSpy).toHaveBeenCalledWith(XMPPEvents.KICKED, true, 'Moderator', 'abc123', 'Bye', false);
            expect(doLeave).toHaveBeenCalledWith(ROOM_JID);
        });

        it('handles the leave of another occupant whose presence has kick status codes in another namespace', () => {
            room.onPresenceUnavailable(presence(OTHER_JID, ''
                + OTHER_NS_X
                    + '<status code="110"/><status code="307"/>'
                    + '<item affiliation="none" role="none"><actor nick="Moderator"/><reason>Bye</reason></item>'
                + '</x>'
                + `<x xmlns="${MUC_USER}"><item affiliation="none" role="none"/></x>`), OTHER_JID);

            expect(emittedEvents()).not.toContain(XMPPEvents.KICKED);
            expect(emittedEvents()).not.toContain(XMPPEvents.MUC_LEFT);
            expect(emitterSpy).toHaveBeenCalledWith(XMPPEvents.MUC_MEMBER_LEFT, OTHER_JID, undefined);
            expect(doLeave).not.toHaveBeenCalled();
        });

        it('handles the leave of another occupant whose presence has an ignore element', () => {
            (room as any).members[OTHER_JID] = {};
            room.onPresenceUnavailable(presence(OTHER_JID, ''
                + '<ignore xmlns="http://jitsi.org/jitmeet/"/>'
                + `<x xmlns="${MUC_USER}"><item affiliation="none" role="none"/></x>`), OTHER_JID);

            expect(emitterSpy).toHaveBeenCalledWith(XMPPEvents.MUC_MEMBER_LEFT, OTHER_JID, undefined);
            expect((room as any).members[OTHER_JID]).toBeUndefined();
        });

        it('handles the destroy of the room', () => {
            room.onPresenceUnavailable(presence(MY_JID, ''
                + `<x xmlns="${MUC_USER}">`
                    + '<item affiliation="none" role="none"/>'
                    + '<destroy jid="other@muc.example.com"><reason>Moved</reason></destroy>'
                + '</x>'), MY_JID);

            expect(emitterSpy).toHaveBeenCalledWith(XMPPEvents.MUC_DESTROYED, 'Moved', 'other@muc.example.com');
            expect(doLeave).toHaveBeenCalledWith(ROOM_JID);
        });

        it('does not read a destroy element in another namespace', () => {
            room.onPresenceUnavailable(presence(OTHER_JID, ''
                + OTHER_NS_X
                    + '<destroy jid="other@muc.example.com"><reason>Moved</reason></destroy>'
                + '</x>'
                + `<x xmlns="${MUC_USER}"><item affiliation="none" role="none"/></x>`), OTHER_JID);

            expect(emittedEvents()).not.toContain(XMPPEvents.MUC_DESTROYED);
            expect(emitterSpy).toHaveBeenCalledWith(XMPPEvents.MUC_MEMBER_LEFT, OTHER_JID, undefined);
            expect(doLeave).not.toHaveBeenCalled();
        });
    });

    describe('onMessage - display-name namespace', () => {
        it('does not read a display-name element in another namespace', () => {
            const xmpp = {
                moderator: new Moderator({
                    options: {}
                } as any),
                options: {},
                addListener: () => {} // eslint-disable-line no-empty-function
            };
            const room = new ChatRoom({} as XmppConnection, 'jid', 'password', xmpp as any, {} /* options */);
            const emitterSpy = spyOn(room.eventEmitter, 'emit');
            const msgStr = '' +
                '<message to="jid" from="fromjid" type="groupchat" id="msg1" xmlns="jabber:client">' +
                    '<body>Hello</body>' +
                    '<display-name xmlns="urn:x" xmlns:q="urn:q" q:xmlns="http://jitsi.org/protocol/display-name" source="token">Other Name</display-name>' +
                '</message>';
            const msg = new DOMParser().parseFromString(msgStr, 'text/xml').documentElement;

            room.onMessage(msg, `${room.roomjid}/nick1`);
            expect(emitterSpy).toHaveBeenCalledWith(
                XMPPEvents.MESSAGE_RECEIVED,
                `${room.roomjid}/nick1`,
                'Hello',
                room.myroomjid,
                null, // stamp
                undefined, // displayName
                false, // isVisitorMessage
                'msg1', // messageId
                undefined, // source
                null); // replyToId
        });
    });

    describe('onMessage - body namespace', () => {
        const ROOM_JID = 'someroom@muc.example.com';
        const OCCUPANT_JID = `${ROOM_JID}/occupant1`;
        let room: ChatRoom;
        let emitterSpy: jasmine.Spy;

        const groupchat = (children: string) => new DOMParser().parseFromString(''
            + `<message to="user@example.com/res" from="${OCCUPANT_JID}" type="groupchat" id="m1" `
                + 'xmlns="jabber:client">'
                + children
            + '</message>', 'text/xml').documentElement;

        const REPLACE = '<replace xmlns="urn:xmpp:message-correct:0" id="m0"/>';

        const emittedEvents = () => emitterSpy.calls.allArgs().map(args => args[0]);

        beforeEach(() => {
            const xmpp = {
                moderator: new Moderator({
                    options: {}
                } as any),
                options: { hosts: {} },
                addListener: () => {}, // eslint-disable-line no-empty-function
                tryParseJSONAndVerify: XMPP.prototype.tryParseJSONAndVerify
            };

            room = new ChatRoom(
                {} as XmppConnection /* connection */,
                ROOM_JID,
                'password',
                xmpp as any,
                {} /* options */);
            room.myroomjid = `${ROOM_JID}/abc123`;
            emitterSpy = spyOn(room.eventEmitter, 'emit');
        });

        it('reads the text of a <body> in the message namespace', () => {
            room.onMessage(groupchat('<body>hello</body>'), OCCUPANT_JID);

            expect(emitterSpy).toHaveBeenCalledWith(XMPPEvents.MESSAGE_RECEIVED,
                OCCUPANT_JID, 'hello', room.myroomjid, null, undefined, false, 'm1', undefined, null);
        });

        it('does not read a <body> in another namespace as the text of the message', () => {
            room.onMessage(groupchat('<body xmlns="urn:example:other">other</body>'), OCCUPANT_JID);

            expect(emittedEvents()).not.toContain(XMPPEvents.MESSAGE_RECEIVED);
        });

        it('reads the <body> in the message namespace next to one in another namespace', () => {
            room.onMessage(groupchat('<body xmlns="urn:example:other">other</body><body>hello</body>'), OCCUPANT_JID);

            expect(emitterSpy).toHaveBeenCalledWith(XMPPEvents.MESSAGE_RECEIVED,
                OCCUPANT_JID, 'hello', room.myroomjid, null, undefined, false, 'm1', undefined, null);
        });

        it('reads the corrected text from a <body> in the message namespace', () => {
            room.onMessage(groupchat(`<body>fixed</body>${REPLACE}`), OCCUPANT_JID);

            expect(emitterSpy).toHaveBeenCalledWith(XMPPEvents.MESSAGE_CORRECTED,
                OCCUPANT_JID, 'm0', 'fixed', null);
        });

        it('does not read a <body> in another namespace as the corrected text', () => {
            room.onMessage(groupchat(`<body xmlns="urn:example:other">other</body>${REPLACE}`), OCCUPANT_JID);

            expect(emittedEvents()).not.toContain(XMPPEvents.MESSAGE_CORRECTED);
        });
    });
});
