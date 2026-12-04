import test from 'node:test';
import assert from 'node:assert/strict';
import {
  formatZaloContactCardHtml,
  parseZaloContactCard,
} from '../src/zalo/contact.js';
import { ZALO_MSG_TYPES } from '../src/zalo/types.js';

test('parseZaloContactCard parses chat.forward contact cards including phone and QR', () => {
  const card = parseZaloContactCard(
    ZALO_MSG_TYPES.CONTACT,
    {
      contactUid: '123456789',
      phone: '+84886251918',
      qrCodeUrl: 'https://zalo-qr.example/qr.jpg',
    },
    {
      contactUid: '123456789',
      phone: '+84886251918',
      qrCodeUrl: 'https://zalo-qr.example/qr.jpg',
    },
  );

  assert.deepEqual(card, {
    uid: '123456789',
    phone: '+84886251918',
    qrUrl: 'https://zalo-qr.example/qr.jpg',
  });
  assert.equal(
    formatZaloContactCardHtml({ ...card, name: 'Trần Văn Nguyên' }),
    '👤 <b>Danh thiếp</b>\nTên: <b>Trần Văn Nguyên</b>\nSĐT: <code>+84886251918</code>\nZalo ID: <code>123456789</code>',
  );
});

test('parseZaloContactCard parses chat.recommended recommened.user and bare zalo.me link cards', () => {
  const withAction = parseZaloContactCard(
    ZALO_MSG_TYPES.LINK,
    {},
    {
      action: 'recommened.user',
      title: 'Trần Văn Nguyên',
      href: 'https://zalo.me/',
      params: JSON.stringify({
        phone: '+84886251918',
        uid: '998877',
        qrCodeUrl: 'https://qr.zdn.vn/card.png',
      }),
    },
  );

  assert.deepEqual(withAction, {
    uid: '998877',
    name: 'Trần Văn Nguyên',
    phone: '+84886251918',
    qrUrl: 'https://qr.zdn.vn/card.png',
  });

  // Even when Zalo omits recommened.user action and uses bare https://zalo.me/ with description phone
  const bareHomeWithDescPhone = parseZaloContactCard(
    ZALO_MSG_TYPES.LINK,
    {},
    {
      title: 'Trần Văn Nguyên',
      href: 'https://zalo.me/',
      description: '+84886251918',
    },
  );

  assert.deepEqual(bareHomeWithDescPhone, {
    name: 'Trần Văn Nguyên',
    phone: '+84886251918',
  });
});

test('parseZaloContactCard parses live Zalo recommened.user payloads with JSON description and numeric UID params', () => {
  const withoutPhone = {
    title: 'Ánh',
    description: '{"qrCodeUrl":"https://qr-talk.zdn.vn/12/496042099/ffdafca0c6ef2fb176fe.jpg"}',
    href: 'https://zalo.me',
    thumb: 'https://s160-26-ava-talk.zadn.vn/15/56ac7f81a208f2d17b64c133024a0968.jpg',
    childnumber: 0,
    action: 'recommened.user',
    params: '7486074910019653757',
    type: '',
  };

  assert.deepEqual(parseZaloContactCard(ZALO_MSG_TYPES.LINK, withoutPhone, withoutPhone), {
    uid: '7486074910019653757',
    name: 'Ánh',
    qrUrl: 'https://qr-talk.zdn.vn/12/496042099/ffdafca0c6ef2fb176fe.jpg',
  });

  const withPhone = {
    title: 'Tran Duc An',
    description: '{"phone":"+84914898965","qrCodeUrl":"https://qr-talk.zdn.vn/9/71255864/6c7b9087b6ca5f9406db.jpg"}',
    href: 'https://zalo.me',
    thumb: 'https://s160-26-ava-talk.zadn.vn/9/ebc236a52bc159e505a0823d9c48ec4d.jpg',
    childnumber: 0,
    action: 'recommened.user',
    params: '322852252927912933',
    type: '',
  };

  const parsedWithPhone = parseZaloContactCard(ZALO_MSG_TYPES.LINK, withPhone, withPhone);
  assert.deepEqual(parsedWithPhone, {
    uid: '322852252927912933',
    name: 'Tran Duc An',
    phone: '+84914898965',
    qrUrl: 'https://qr-talk.zdn.vn/9/71255864/6c7b9087b6ca5f9406db.jpg',
  });
  assert.equal(
    formatZaloContactCardHtml(parsedWithPhone!),
    '👤 <b>Danh thiếp</b>\nTên: <b>Tran Duc An</b>\nSĐT: <code>+84914898965</code>\nZalo ID: <code>322852252927912933</code>',
  );
});

test('parseZaloContactCard does not misclassify normal web links or group invite links', () => {
  assert.equal(
    parseZaloContactCard(
      ZALO_MSG_TYPES.LINK,
      {},
      { action: 'recommened.link', title: 'VnExpress', href: 'https://vnexpress.net/tin-tuc' },
    ),
    null,
  );

  assert.equal(
    parseZaloContactCard(
      ZALO_MSG_TYPES.LINK,
      {},
      { action: 'recommened.link', title: 'Nhóm B11', href: 'https://zalo.me/g/abcxyz123' },
    ),
    null,
  );
});
