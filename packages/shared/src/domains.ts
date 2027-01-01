// Second-level labels under which country registries sell names (com.pk, co.tz, or.at). Under any
// two-letter domain these count as part of the suffix, whether or not the list below names them.
const REGISTRY_LABELS = new Set(['ac', 'co', 'com', 'edu', 'go', 'gob', 'gouv', 'gov', 'mil', 'ne', 'net', 'nom', 'or', 'org', 'sch'])

// Hosting names whose customers sit at different depths: every host below them stands alone
const SHARED_HOSTING = ['amazonaws.com', 'appspot.com', 'azure.com', 'cloudfront.net', 'railway.app', 'run.app', 'ts.net']

// Well-known multi-label public suffixes (ccTLD second-level registries & shared hosting roots)
// so distinct tenants under e.g. *.co.uk or *.com.au are never treated as the same domain.
const MULTI_LABEL_PUBLIC_SUFFIXES = new Set([
  // UK
  'ac.uk', 'co.uk', 'gov.uk', 'ltd.uk', 'me.uk', 'net.uk', 'nhs.uk', 'org.uk', 'plc.uk', 'police.uk', 'sch.uk',
  // Australia & New Zealand
  'asn.au', 'com.au', 'edu.au', 'gov.au', 'id.au', 'net.au', 'org.au',
  'ac.nz', 'co.nz', 'gen.nz', 'geek.nz', 'govt.nz', 'iwi.nz', 'kiwi.nz', 'maori.nz', 'mil.nz', 'net.nz', 'org.nz', 'school.nz',
  // Japan & Korea
  'ac.jp', 'ad.jp', 'co.jp', 'ed.jp', 'go.jp', 'gr.jp', 'lg.jp', 'ne.jp', 'or.jp',
  'ac.kr', 'co.kr', 'go.kr', 'hs.kr', 'kg.kr', 'mil.kr', 'ms.kr', 'ne.kr', 'or.kr', 'pe.kr', 're.kr', 'sc.kr',
  // Americas
  'agr.br', 'art.br', 'blog.br', 'com.br', 'edu.br', 'emp.br', 'eng.br', 'esp.br', 'etc.br', 'gov.br', 'ind.br', 'inf.br', 'mil.br', 'net.br', 'org.br', 'rec.br', 'srv.br', 'tmp.br', 'tur.br', 'tv.br', 'vlog.br', 'wiki.br',
  'com.ar', 'edu.ar', 'gob.ar', 'gov.ar', 'int.ar', 'mil.ar', 'net.ar', 'org.ar', 'tur.ar',
  'com.mx', 'edu.mx', 'gob.mx', 'net.mx', 'org.mx',
  'com.co', 'edu.co', 'gov.co', 'mil.co', 'net.co', 'nom.co', 'org.co',
  'com.pe', 'edu.pe', 'gob.pe', 'mil.pe', 'net.pe', 'nom.pe', 'org.pe',
  'co.ve', 'com.ve', 'edu.ve', 'gob.ve', 'info.ve', 'net.ve', 'org.ve', 'web.ve',
  'ab.ca', 'bc.ca', 'mb.ca', 'nb.ca', 'nf.ca', 'nl.ca', 'ns.ca', 'nt.ca', 'nu.ca', 'on.ca', 'pe.ca', 'qc.ca', 'sk.ca', 'yk.ca',
  // Asia
  'ac.cn', 'com.cn', 'edu.cn', 'gov.cn', 'mil.cn', 'net.cn', 'org.cn',
  'com.hk', 'edu.hk', 'gov.hk', 'idv.hk', 'net.hk', 'org.hk',
  'club.tw', 'com.tw', 'ebiz.tw', 'edu.tw', 'game.tw', 'gov.tw', 'idv.tw', 'mil.tw', 'net.tw', 'org.tw',
  'com.sg', 'edu.sg', 'gov.sg', 'net.sg', 'org.sg', 'per.sg',
  'ac.in', 'co.in', 'edu.in', 'firm.in', 'gen.in', 'gov.in', 'ind.in', 'mil.in', 'net.in', 'nic.in', 'org.in', 'res.in',
  'ac.id', 'biz.id', 'co.id', 'desa.id', 'go.id', 'mil.id', 'my.id', 'net.id', 'or.id', 'ponpes.id', 'sch.id', 'web.id',
  'com.my', 'edu.my', 'gov.my', 'mil.my', 'name.my', 'net.my', 'org.my',
  'com.ph', 'edu.ph', 'gov.ph', 'i.ph', 'mil.ph', 'net.ph', 'ngo.ph', 'org.ph',
  'ac.th', 'co.th', 'go.th', 'in.th', 'mi.th', 'net.th', 'or.th',
  'ac.vn', 'biz.vn', 'com.vn', 'edu.vn', 'gov.vn', 'health.vn', 'info.vn', 'int.vn', 'name.vn', 'net.vn', 'org.vn', 'pro.vn',
  // Europe, Middle East, Africa
  'ac.at', 'co.at', 'gv.at', 'or.at',
  'com.pl', 'edu.pl', 'gov.pl', 'info.pl', 'net.pl', 'org.pl',
  'com.tr', 'edu.tr', 'gen.tr', 'gov.tr', 'k12.tr', 'mil.tr', 'net.tr', 'org.tr', 'web.tr',
  'com.ua', 'edu.ua', 'gov.ua', 'in.ua', 'net.ua', 'org.ua',
  'ac.il', 'co.il', 'gov.il', 'idf.il', 'k12.il', 'muni.il', 'net.il', 'org.il',
  'ac.za', 'co.za', 'edu.za', 'gov.za', 'law.za', 'mil.za', 'net.za', 'nom.za', 'org.za', 'web.za',
  'com.eg', 'edu.eg', 'eun.eg', 'gov.eg', 'mil.eg', 'name.eg', 'net.eg', 'org.eg', 'sci.eg',
  'com.sa', 'edu.sa', 'gov.sa', 'med.sa', 'net.sa', 'org.sa', 'pub.sa', 'sch.sa',
  'com.ng', 'edu.ng', 'gov.ng', 'i.ng', 'mil.ng', 'mobi.ng', 'name.ng', 'net.ng', 'org.ng', 'sch.ng',
  'ac.ke', 'co.ke', 'go.ke', 'info.ke', 'me.ke', 'mobi.ke', 'ne.ke', 'or.ke', 'sc.ke',
  // Common multi-tenant hosting suffixes
  'azurewebsites.net', 'github.io', 'gitlab.io', 'herokuapp.com', 'netlify.app', 'pages.dev', 'vercel.app', 'workers.dev',
  'firebaseapp.com', 'fly.dev', 'onrender.com', 'web.app', 'your-storageshare.de', 'ngrok.app', 'ngrok.io', 'ngrok-free.app',
  // Names handed out for home servers
  'ddns.net', 'diskstation.me', 'dscloud.me', 'duckdns.org', 'dynu.net', 'dynv6.net', 'freeddns.org', 'hopto.org', 'i234.me',
  'myds.me', 'myfritz.net', 'myqnapcloud.com', 'mywire.org', 'no-ip.org', 'selfhost.eu', 'spdns.de', 'synology.me', 'sytes.net', 'zapto.org',
  // Names sold below a company's own domain
  'br.com', 'cn.com', 'co.com', 'com.de', 'de.com', 'eu.com', 'gb.net', 'jpn.com', 'ru.com', 'sa.com', 'se.net', 'uk.com', 'uk.net', 'us.com', 'za.com'
])

/**
 * Returns the public-suffix-aware registrable domain (eTLD+1) for a hostname,
 * or the normalized IP literal / single-label host (e.g. localhost).
 * Returns null if the input is empty or is itself a bare public suffix (e.g. "co.uk").
 */
export function registrableDomain(rawHost: string): string | null {
  const host = rawHost.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '')
  if (!host) return null
  // IPv4 or IPv6 literal
  if (/^\d+(?:\.\d+){3}$/.test(host) || host.includes(':')) return host
  const labels = host.split('.').filter(Boolean)
  if (labels.length === 0) return null
  if (labels.length === 1) return labels[0]
  const lastTwo = `${labels[labels.length - 2]}.${labels[labels.length - 1]}`
  if (SHARED_HOSTING.some((s) => host.endsWith(`.${s}`))) return host
  const [secondLevel, topLevel] = labels.slice(-2)
  if (MULTI_LABEL_PUBLIC_SUFFIXES.has(lastTwo) || (topLevel.length === 2 && REGISTRY_LABELS.has(secondLevel))) {
    if (labels.length < 3) return null
    return `${labels[labels.length - 3]}.${lastTwo}`
  }
  return lastTwo
}

export function isSameRegistrableDomain(hostA: string, hostB: string): boolean {
  const a = registrableDomain(hostA)
  const b = registrableDomain(hostB)
  return Boolean(a && b && a === b)
}

// Mail domains on which many people who have nothing to do with each other have an address: webmail, internet
// providers, and services that send each customer's mail from their own name
const SHARED_MAIL_DOMAINS = new Set(
  (
    // Webmail
    'gmail.com googlemail.com outlook.com hotmail.com live.com msn.com passport.com yahoo.com ymail.com rocketmail.com ' +
    'myyahoo.com icloud.com me.com mac.com aol.com aim.com proton.me protonmail.com protonmail.ch pm.me fastmail.com ' +
    'fastmail.fm zoho.com zohomail.com zohomail.eu mail.com email.com usa.com gmx.com gmx.net gmx.de gmx.at gmx.ch gmx.us ' +
    'web.de mail.ru bk.ru inbox.ru list.ru internet.ru yandex.com yandex.ru ya.ru rambler.ru tutanota.com tutamail.com ' +
    'tuta.io tuta.com keemail.me hey.com hushmail.com mailbox.org posteo.de posteo.net runbox.com startmail.com ' +
    'duck.com lycos.com inbox.com inbox.lv juno.com netzero.net netscape.net excite.com mailinator.com ' +
    'qq.com foxmail.com 163.com 126.com yeah.net sina.com sina.cn sohu.com aliyun.com naver.com hanmail.net daum.net ' +
    'nate.com kakao.com rediffmail.com seznam.cz wp.pl o2.pl onet.pl interia.pl op.pl abv.bg ukr.net centrum.cz ' +
    'freemail.hu citromail.hu libero.it virgilio.it tiscali.it alice.it tin.it bol.com.br uol.com.br terra.com.br ' +
    // Internet providers
    'comcast.net xfinity.com att.net sbcglobal.net bellsouth.net pacbell.net ameritech.net swbell.net prodigy.net ' +
    'verizon.net charter.net spectrum.net roadrunner.com twc.com cox.net optonline.net optimum.net earthlink.net ' +
    'mindspring.com frontier.com frontiernet.net windstream.net centurylink.net centurytel.net embarqmail.com q.com ' +
    'suddenlink.net mediacombb.net wowway.com tds.net peoplepc.com rogers.com shaw.ca sympatico.ca bell.net telus.net ' +
    'videotron.ca btinternet.com btopenworld.com virginmedia.com ntlworld.com blueyonder.co.uk sky.com talktalk.net ' +
    'tiscali.co.uk plus.net orange.fr wanadoo.fr free.fr sfr.fr laposte.net neuf.fr bbox.fr t-online.de freenet.de ' +
    'arcor.de vodafone.de online.de telenet.be skynet.be proximus.be ziggo.nl kpnmail.nl planet.nl hetnet.nl home.nl ' +
    'xs4all.nl bluewin.ch hispeed.ch telia.com telefonica.net bigpond.com bigpond.net.au optusnet.com.au ' +
    'iinet.net.au tpg.com.au xtra.co.nz docomo.ne.jp ezweb.ne.jp softbank.ne.jp nifty.com ' +
    // Mail sent for others
    'privaterelay.appleid.com onmicrosoft.com googlegroups.com groups.io substack.com beehiiv.com ghost.io ' +
    'shopifyemail.com mailchimpapp.com mailchimpapp.net mcsv.net rsgsv.net ccsend.com sendgrid.net amazonses.com ' +
    'mailgun.org mailgun.net mandrillapp.com sendinblue.com brevosend.com klaviyomail.com hubspotemail.net ' +
    'mktomail.com exacttarget.com convertkit-mail.com convertkit-mail2.com kit-mail.com mailerlite.com mlsend.com ' +
    'createsend.com cmail19.com cmail20.com simplelogin.com simplelogin.co anonaddy.com anonaddy.me addy.io mozmail.com ' +
    'craigslist.org'
  ).split(' ')
)

// The same mail services under a country's ending: yahoo.co.uk, hotmail.fr
const SHARED_MAIL_NAMES = /^(?:yahoo|ymail|hotmail|outlook|live|gmx|yandex)\.(?:com?\.)?[a-z]{2}$/

/**
 * Whether unrelated people write from this domain, so that one of them says nothing about the others. A name below
 * such a domain counts as shared too.
 */
export function isSharedMailDomain(rawDomain: string): boolean {
  const labels = rawDomain.trim().toLowerCase().split('.')
  return labels.some((_, i) => {
    const domain = labels.slice(i).join('.')
    return SHARED_MAIL_DOMAINS.has(domain) || SHARED_MAIL_NAMES.test(domain)
  })
}
