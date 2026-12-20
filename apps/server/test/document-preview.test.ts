import { crc32, deflateRawSync } from 'node:zlib';
import { describe, expect, test } from 'vitest';
import { bootServer, req } from './helpers.js';

type TestServer = ReturnType<typeof bootServer>;

const MIME = {
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
} as const;

function zip(files: Record<string, string>): Uint8Array {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const nameBytes = Buffer.from(name);
    const plain = Buffer.from(text);
    const packed = deflateRawSync(plain);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc32(plain), 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(plain.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    locals.push(local, nameBytes, packed);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(crc32(plain), 16);
    central.writeUInt32LE(packed.length, 20);
    central.writeUInt32LE(plain.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBytes);
    offset += local.length + nameBytes.length + packed.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...locals, directory, end]));
}

async function upload(s: TestServer, fileName: string, bytes: Uint8Array): Promise<string> {
  const ext = fileName.slice(fileName.lastIndexOf('.') + 1) as keyof typeof MIME;
  const grantRes = await req(s.app, 'POST', '/api/uploads/grant', {
    kind: 'attachment',
    fileName,
    mimeType: MIME[ext],
    size: bytes.byteLength,
  });
  const grant = (await grantRes.json()) as { uploadUrl: string; grant: string };
  const form = new FormData();
  form.set('grant', grant.grant);
  form.set('file', new Blob([new Uint8Array(bytes)], { type: MIME[ext] }), fileName);
  const res = await s.app.request(`${grant.uploadUrl}/upload`, { method: 'POST', body: form });
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

async function preview(s: TestServer, fileName: string, bytes: Uint8Array) {
  const id = await upload(s, fileName, bytes);
  const res = await req(s.app, 'GET', `/api/attachments/${id}/document-preview`);
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

const WORD = zip({
  'word/document.xml':
    '<w:document><w:body><w:p><w:r><w:t>第一阶段计划</w:t></w:r></w:p><w:p><w:r><w:t>先做</w:t></w:r><w:r><w:t>桌面端 &amp; 网页</w:t></w:r></w:p><w:p></w:p></w:body></w:document>',
});

const SLIDES = zip({
  'ppt/slides/slide10.xml': '<p:sld><a:t>收尾</a:t></p:sld>',
  'ppt/slides/slide2.xml': '<p:sld><a:t>定价</a:t><a:t>三档</a:t></p:sld>',
  'ppt/slides/slide1.xml': '<p:sld><a:t>封面</a:t></p:sld>',
  'ppt/slideLayouts/slideLayout1.xml': '<p:sldLayout><a:t>版式</a:t></p:sldLayout>',
});

const WORKBOOK = zip({
  'xl/workbook.xml':
    '<workbook><sheets><sheet name="薪资" sheetId="1" r:id="rId1"/><sheet name="福利" sheetId="2" r:id="rId2"/></sheets></workbook>',
  'xl/_rels/workbook.xml.rels':
    '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="/xl/worksheets/sheet2.xml"/></Relationships>',
  'xl/sharedStrings.xml': '<sst><si><t>公司 A</t></si><si><r><t>公司 B</t></r></si></sst>',
  'xl/worksheets/sheet1.xml':
    '<worksheet><sheetData><row><c t="s"><v>0</v></c><c><v>45</v></c></row><row><c t="s"><v>1</v></c><c t="inlineStr"><is><t>52 万</t></is></c></row><row><c><v> </v></c></row></sheetData></worksheet>',
  'xl/worksheets/sheet2.xml':
    '<worksheet><sheetData><row><c t="s"><v>1</v></c><c t="inlineStr"><is><t>补充医疗</t></is></c></row></sheetData></worksheet>',
});

describe('an office file opens as its text', () => {
  const s = bootServer();

  test('a Word document reads as its paragraphs', async () => {
    expect(await preview(s, '计划.docx', WORD)).toEqual({
      status: 200,
      body: {
        kind: 'document',
        title: '计划.docx',
        sections: [{ title: 'Document', lines: ['第一阶段计划', '先做 桌面端 & 网页'] }],
      },
    });
  });

  test('a deck reads slide by slide in slide order, without its layouts', async () => {
    expect(await preview(s, '评审.pptx', SLIDES)).toEqual({
      status: 200,
      body: {
        kind: 'presentation',
        title: '评审.pptx',
        sections: [
          { title: 'Slide 1', lines: ['封面'] },
          { title: 'Slide 2', lines: ['定价', '三档'] },
          { title: 'Slide 3', lines: ['收尾'] },
        ],
      },
    });
  });

  test('a workbook reads sheet by sheet under the names its tabs carry', async () => {
    expect(await preview(s, 'offer对比.xlsx', WORKBOOK)).toEqual({
      status: 200,
      body: {
        kind: 'spreadsheet',
        title: 'offer对比.xlsx',
        sections: [
          { title: '薪资', lines: ['公司 A | 45', '公司 B | 52 万'] },
          { title: '福利', lines: ['公司 B | 补充医疗'] },
        ],
      },
    });
  });

  test('text a generator wrote as character references reads as the characters', async () => {
    const escaped = zip({
      'xl/worksheets/sheet1.xml':
        '<worksheet><sheetData><row><c t="inlineStr"><is><t>&#20844;&#21496; A</t></is></c><c t="inlineStr"><is><t>52 &#x4E07;</t></is></c><c t="inlineStr"><is><t>&amp;#20844; &#xFFFFFFF;</t></is></c></row></sheetData></worksheet>',
    });
    expect((await preview(s, '导出.xlsx', escaped)).body.sections).toEqual([
      { title: 'Sheet 1', lines: ['公司 A | 52 万 | &#20844; &#xFFFFFFF;'] },
    ]);
  });

  test('a workbook without a sheet list still reads its sheets in order', async () => {
    const bare = zip({
      'xl/worksheets/sheet2.xml':
        '<worksheet><sheetData><row><c><v>2</v></c></row></sheetData></worksheet>',
      'xl/worksheets/sheet1.xml':
        '<worksheet><sheetData><row><c><v>1</v></c></row></sheetData></worksheet>',
    });
    expect((await preview(s, '草稿.xlsx', bare)).body.sections).toEqual([
      { title: 'Sheet 1', lines: ['1'] },
      { title: 'Sheet 2', lines: ['2'] },
    ]);
  });

  test.each([
    [
      'a file that is not a zip',
      '坏的.docx',
      new TextEncoder().encode('not a document at all'),
      415,
    ],
    ['a document missing its body', '空的.docx', zip({ '[Content_Types].xml': '<Types/>' }), 422],
    [
      'a document that declares XML entities',
      '实体.docx',
      zip({ 'word/document.xml': '<!DOCTYPE x [<!ENTITY a "b">]><w:document/>' }),
      415,
    ],
  ])('%s answers with a status the panel turns into a download', async (_, name, bytes, status) => {
    expect((await preview(s, name, bytes)).status).toBe(status);
  });
});
