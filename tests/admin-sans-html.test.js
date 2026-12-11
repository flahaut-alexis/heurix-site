import { describe, it, expect } from "vitest";
import { JSDOM } from "jsdom";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { parseAst } from "vite";

/* DEUX GARDES CONTRE L'INSERTION D'UNE DONNEE COMME DU HTML (12 decembre 2026).
 *
 * Le defaut : supervision.html concatenait dans innerHTML les termes cherches
 * par des visiteurs anonymes, sur la page ou la cle d'administration est
 * saisie. Les noms de catalogue, choisis par les clients, y entraient aussi.
 *
 * GARDE 1 -- pages d'administration. Perimetre derive : tout script qui porte
 * « /v1/admin/ » dans une CHAINE (un commentaire ne compte pas). Aucune valeur
 * non litterale n'y entre dans un puits HTML.
 *
 * ELLE N'EST PAS ETENDUE AU RESTE DU SITE, et c'est mesure : 117 insertions y
 * prennent une valeur non litterale, presque toutes deja echappees ou faites de textes
 * du depot. La regle y rougirait sur des cas legitimes.
 *
 * GARDE 2 -- tout le site. Un echappeur employe dans un attribut doit
 * neutraliser le guillemet qui le delimite. On EXECUTE l'echappeur du fichier
 * au lieu d'en tenir une liste. Elle ne voit pas une donnee inseree sans aucun
 * echappeur, ni un echappeur imbrique dans T().
 */

const RACINE = path.resolve(__dirname, "..");

function scriptsDuSite() {
  const fichiers = execFileSync("git", ["ls-files", "*.js", "*.html"], { cwd: RACINE, encoding: "utf8" })
    .trim().split("\n").filter((f) => !/^(tests|docs|scripts)\//.test(f));
  return fichiers.flatMap((f) => {
    const texte = fs.readFileSync(path.join(RACINE, f), "utf8");
    if (f.endsWith(".js")) return [{ f, src: texte }];
    return [...new JSDOM(texte).window.document.querySelectorAll("script:not([src])")]
      .filter((s) => /^(module|text\/javascript)?$/.test(s.type) && s.textContent.trim())
      .map((s) => ({ f, src: s.textContent }));
  });
}

const analyser = (src) => parseAst(src, { allowReturnOutsideFunction: true });

function parcourir(n, visite, parents = []) {
  if (Array.isArray(n)) { n.forEach((x) => parcourir(x, visite, parents)); return; }
  if (!n || typeof n.type !== "string") return;
  visite(n, parents);
  for (const k of Object.keys(n)) {
    if (n[k] && typeof n[k] === "object") parcourir(n[k], visite, [...parents, n]);
  }
}

// ------------------------------------------------------------------ garde 1

const PROPRIETES = new Set(["innerHTML", "outerHTML", "srcdoc"]);
const METHODES = { insertAdjacentHTML: 1, write: 0, writeln: 0, createContextualFragment: 0, setHTMLUnsafe: 0 };
const nomDe = (m) => (m.computed ? m.property.value : m.property.name);

function constant(n) {
  if (!n) return true;
  if (n.type === "Literal") return true;
  if (n.type === "TemplateLiteral") return n.expressions.every(constant);
  if (n.type === "BinaryExpression") return constant(n.left) && constant(n.right);
  if (n.type === "ConditionalExpression") return constant(n.consequent) && constant(n.alternate);
  return false;
}

function insertionsNonLitterales(src) {
  const trouvees = [];
  parcourir(analyser(src), (n) => {
    let valeur;
    if (n.type === "AssignmentExpression" && n.left.type === "MemberExpression" &&
        PROPRIETES.has(nomDe(n.left))) valeur = n.right;
    if (n.type === "CallExpression" && n.callee.type === "MemberExpression" &&
        Object.hasOwn(METHODES, nomDe(n.callee) ?? "")) valeur = n.arguments[METHODES[nomDe(n.callee)]];
    if (valeur && !constant(valeur)) trouvees.push(src.slice(n.start, n.end).slice(0, 100));
  });
  return trouvees;
}

function appelleAdministration(src) {
  if (!src.includes("/v1/admin/")) return false;
  let oui = false;
  parcourir(analyser(src), (n) => {
    const v = n.type === "Literal" ? n.value : n.type === "TemplateElement" ? n.value.cooked : null;
    if (typeof v === "string" && v.includes("/v1/admin/") && !v.includes("<")) oui = true;
  });
  return oui;
}

// ------------------------------------------------------------------ garde 2

/** Les echappeurs du fichier, juges a l'execution : f("<") rend "&lt;". */
function echappeurs(ast, src) {
  const candidats = [];
  parcourir(ast, (n) => {
    if (n.type === "FunctionDeclaration" && n.params.length === 1) {
      const code = src.slice(n.start, n.end);
      if (code.includes(".replace(")) candidats.push({ nom: n.id.name, code });
    }
  });
  const rendu = {};
  for (const { nom } of candidats) {
    try {
      const f = new Function(candidats.map((c) => c.code).join("\n") + "\nreturn " + nom + ";")();
      if (f("<") === "&lt;") rendu[nom] = f;
    } catch { /* depend d'autre chose que de ses voisins : pas un echappeur */ }
  }
  return rendu;
}

function attributsMalEchappes(src) {
  const ast = analyser(src);
  const fns = echappeurs(ast, src);
  const trouves = [];

  const appel = (n) => (n?.type === "CallExpression" && Object.hasOwn(fns, n.callee.name ?? "") ? n.callee.name : null);
  // `var pid = esc(p.id)` puis pid dans l'attribut : on remonte a la
  // declaration de la fonction englobante la plus proche.
  function resoudre(n, parents) {
    if (n.type !== "Identifier") return appel(n);
    for (const p of [...parents].reverse()) {
      if (!/Function/.test(p.type) && p.type !== "Program") continue;
      if ((p.params || []).some((x) => x.name === n.name)) return null;
      let init;
      parcourir(p.body, (d, au) => {
        if (d.type === "VariableDeclarator" && d.id.name === n.name &&
            !au.some((x) => /Function/.test(x.type))) init = d.init;
      });
      if (init !== undefined) return appel(init);
    }
    return null;
  }

  parcourir(ast, (n, parents) => {
    const p = parents[parents.length - 1];
    let morceaux;
    const plat = (x) => (x.type === "BinaryExpression" && x.operator === "+" ? [...plat(x.left), ...plat(x.right)] : [x]);
    if (n.type === "BinaryExpression" && n.operator === "+" && !(p?.type === "BinaryExpression" && p.operator === "+")) {
      morceaux = plat(n);
    } else if (n.type === "TemplateLiteral") {
      morceaux = n.quasis.flatMap((q, i) => [{ type: "Literal", value: q.value.cooked }, n.expressions[i]]).filter(Boolean);
    } else return;

    let balise = false, guillemet = "";
    for (const m of morceaux) {
      if (m.type === "Literal") {
        for (const c of String(m.value)) {
          if (guillemet) { if (c === guillemet) guillemet = ""; }
          else if (!balise) balise = c === "<";
          else if (c === ">") balise = false;
          else if (c === '"' || c === "'") guillemet = c;
        }
      } else if (guillemet) {
        const nom = resoudre(m, parents);
        if (nom && fns[nom](guillemet).includes(guillemet)) {
          trouves.push(`${src.slice(m.start, m.end)} entre ${guillemet} : ${nom}() ne neutralise pas ce guillemet`);
        }
      }
    }
  });
  return trouves;
}

// ------------------------------------------------------------------- preuves

describe("pages d'administration : aucune donnee n'entre comme du HTML", () => {
  const pages = scriptsDuSite().filter((s) => appelleAdministration(s.src));

  it("le perimetre derive n'est pas vide et contient la supervision", () => {
    expect(pages.map((s) => s.f)).toContain("supervision.html");
  });

  it("aucune insertion HTML n'y prend une valeur non litterale", () => {
    expect(pages.flatMap((s) => insertionsNonLitterales(s.src).map((t) => s.f + " : " + t))).toEqual([]);
  });

  it.each([
    "z.innerHTML = h;",
    "z.innerHTML = '<td>' + t.terme + '</td>';",
    "z.innerHTML += t.terme;",
    "z.innerHTML = `<td>${t.terme}</td>`;",
    "z.innerHTML = ok ? '<b>oui</b>' : t.terme;",
    "z['innerHTML'] = h;",
    "z.outerHTML = h;",
    "z.insertAdjacentHTML('beforeend', h);",
    "document.write(h);",
  ])("rougit sur une affectation fabriquee : %s", (src) => {
    expect(insertionsNonLitterales(src)).toHaveLength(1);
  });

  it.each([
    "z.innerHTML = '';",
    "z.innerHTML = '<p>' + 'constant' + '</p>';",
    "z.textContent = t.terme;",
    "var avant = z.innerHTML;",
  ])("laisse passer : %s", (src) => {
    expect(insertionsNonLitterales(src)).toEqual([]);
  });

  it("un commentaire qui cite la route ne fait pas entrer un script", () => {
    expect(appelleAdministration("// voir /v1/admin/keys\nz.innerHTML = h;")).toBe(false);
    expect(appelleAdministration("fetch(API + '/v1/admin/keys');")).toBe(true);
  });
});

describe("attributs : l'echappeur neutralise le guillemet qui delimite", () => {
  it("sur tous les scripts du site", () => {
    expect(scriptsDuSite().flatMap((s) => attributsMalEchappes(s.src).map((t) => s.f + " : " + t))).toEqual([]);
  }, 30000);

  const ESC = "function esc(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;'); }\n" +
              "function escAttr(s) { return esc(s).replace(/'/g, '&#39;').replace(/\"/g, '&quot;'); }\n";

  it.each([
    `z = '<a data-x="' + esc(v) + '">';`,
    `z = "<a data-x='" + esc(v) + "'>";`,
    "z = `<a data-x=\"${esc(v)}\">`;",
    `function r(v) { var pid = esc(v); return "<a data-x='" + pid + "'>"; }`,
  ])("rougit sur un attribut fabrique : %s", (src) => {
    expect(attributsMalEchappes(ESC + src)).toHaveLength(1);
  });

  it.each([
    `z = '<a data-x="' + escAttr(v) + '">';`,
    `z = "<a data-x='" + escAttr(v) + "'>" + esc(v) + "</a>";`,
  ])("laisse passer : %s", (src) => {
    expect(attributsMalEchappes(ESC + src)).toEqual([]);
  });
});

describe("supervision : les valeurs s'affichent comme du texte", () => {
  it("un terme, un nom de catalogue et une alerte portant un chevron restent du texte", async () => {
    const texte = "joint <plat> 3/4";   // inerte : aucune charge, un chevron suffit
    const vue = {
      alertes: [{ niveau: "important", message: "« " + texte + " »" }],
      comptes: { total: 1, sans_societe: 0, ayant_indexe: 1, cles_serveur: 1, par_plan: { scale: 1 }, avec_ranking: 0 },
      usage: { recherches: 1, ranking: 0, erreurs_24h: 0 },
      debit: { pointe_7j_req_s: 0.1, charge_pct: 1, plafond_mesure_req_s: 25, seuil_alerte_req_s: 12, actuel_req_s: 0 },
      catalogues: { total: 1, produits: 5, plus_gros: [{ nom: texte, produits: 5 }] },
      serveur: { occupation_pct: 1, capacite_produits_estimee: 100, memoire_service_mo: 1, memoire_totale_mo: 2,
                 disque_libre_pct: 50, disque_libre_go: 10 },
      acquisition: { sans_resultat_30j: [{ terme: texte, n: 2 }], termes_30j: [{ terme: texte, n: 3, resultats: 4 }] },
    };
    const dom = new JSDOM(fs.readFileSync(path.join(RACINE, "supervision.html"), "utf8"), {
      runScripts: "dangerously", url: "http://localhost/",
      beforeParse(w) {
        w.setInterval = () => 0;
        w.fetch = (u) => Promise.resolve({ ok: true, status: 200,
          json: () => Promise.resolve(u.includes("/accounts") ? { elements: [] } : vue) });
      },
    });
    const d = dom.window.document;
    d.getElementById("cle").value = "cle-factice";
    d.getElementById("entrer").click();
    await new Promise((r) => setTimeout(r, 20));

    const tableau = d.getElementById("tableau");
    expect(tableau.hidden).toBe(false);
    expect(tableau.querySelector("plat"), "le chevron est devenu une balise").toBeNull();
    expect([...tableau.querySelectorAll("td")].filter((td) => td.textContent === texte)).toHaveLength(3);
    expect(tableau.querySelector(".alerte").textContent).toBe("« " + texte + " »");
  });
});
