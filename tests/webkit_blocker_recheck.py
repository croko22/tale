"""Run a targeted native regression using the shared ephemeral WebKit runner."""

import argparse
import json

from independent_fixture import fixture
from webkit_smoke import main


SCRIPT = """
(async () => {
  const wait = async predicate => {
    for(let i=0;i<300;i++){if(predicate())return;await new Promise(r=>setTimeout(r,50));}
    throw new Error('Harness did not become ready');
  };
  const check = (value,message) => {if(!value)throw new Error(message);};
  await wait(()=>window.epubHarness);
  const h=window.epubHarness, kind=KIND;
  if(kind==='section-fixed') {
    let error='';try{await h.open();}catch(e){error=String(e);}
    await h.close();
    check(error==='Error: Fixed-layout EPUBs are not supported yet.','Wrong fixed-layout rejection: '+error);
    check(h.saves.length===0,'Unsupported layout saved progress');
    return {ok:true,kind,error,saves:0};
  }
  const state=await h.open();
  const doc=document.querySelector('iframe.active').contentDocument;
  if(kind==='appearance') {
    const p=doc.querySelector('p'), em=p.querySelector('em'), w=doc.defaultView;
    const light={size:w.getComputedStyle(p).fontSize,color:w.getComputedStyle(p).color,em:w.getComputedStyle(em).fontSize};
    check(light.size==='18px'&&light.color==='rgb(41, 39, 33)'&&light.em==='18px','Publisher important rules won: '+JSON.stringify(light));
    p.style.setProperty('font-size','61px','important');
    p.style.setProperty('color','red','important');
    em.style.setProperty('font-size','51px','important');
    await h.reflow(26);
    const dark={size:w.getComputedStyle(p).fontSize,color:w.getComputedStyle(p).color,em:w.getComputedStyle(em).fontSize,italic:w.getComputedStyle(em).fontStyle,heading:w.getComputedStyle(doc.querySelector('h1')).fontSize,background:w.getComputedStyle(doc.documentElement).backgroundColor};
    check(dark.size==='26px'&&dark.color==='rgb(222, 222, 213)'&&dark.em==='26px'&&dark.italic==='italic'&&dark.heading==='52px'&&dark.background==='rgb(30, 34, 33)','Appearance/semantics mismatch: '+JSON.stringify(dark));
    await h.close();return {ok:true,kind,light,dark};
  }
  check(state.chapter===0&&state.anchor.image===0,'Missing source cover anchor');
  const svg=doc.querySelector('svg'), embedded=svg.querySelector('image');
  check(svg.getBoundingClientRect().width>0,'SVG cover is invisible');
  const href=embedded.getAttribute('href')||embedded.getAttribute('xlink:href');
  check(href&&href.startsWith('blob:'),'Embedded image URL was not rewritten');
  const image=new Image();image.src=href;await image.decode();
  check(image.naturalWidth===120,'Embedded SVG image MIME/resource broke');
  const saved=h.saves[h.saves.length-1], next=await h.turn(1);
  check(next.chapter===1,'SVG cover prevented traversal');
  await h.close();
  const cover=await h.open({locator:saved[1],locatorVersion:saved[2],sentenceIndex:saved[3],updatedAt:1});
  check(cover.chapter===0&&cover.anchor.image===0,'Exact SVG cover restoration failed');
  await h.close();return {ok:true,kind,nextChapter:next.chapter,restoredChapter:cover.chapter,image:cover.anchor.image,embeddedWidth:image.naturalWidth};
})().then(result=>window.webkit.messageHandlers.epubTest.postMessage(JSON.stringify(result)),
error=>window.webkit.messageHandlers.epubTest.postMessage(JSON.stringify({ok:false,error:String(error),stack:error.stack})));
"""


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("kind", choices=["appearance", "svg-cover", "svg-spine", "section-fixed"])
    kind = parser.parse_args().kind
    main(fixture(kind), SCRIPT.replace("KIND", json.dumps(kind)))
