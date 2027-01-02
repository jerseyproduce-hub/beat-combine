// public/app.js — voting page UI

const statusEl = document.getElementById("status");
const entriesEl = document.getElementById("entries");
const resultsEl = document.getElementById("results");
const resultsList = document.getElementById("results-list");
const totalEl = document.getElementById("total-votes");
const closedEl = document.getElementById("closed");

let state = { voting_open: true, results_public: true, has_voted: false, entries: [] };

async function init() {
  try {
    const res = await fetch("/api/entries", { headers: { accept: "application/json" } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    state = await res.json();
    render();
    if (state.results_public) await loadResults();
  } catch (err) {
    console.error(err);
    statusEl.textContent = "Sorry — we couldn't load the entries. Please refresh.";
  }
}

function render() {
  statusEl.hidden = true;

  if (!state.voting_open) {
    closedEl.hidden = false;
  }

  if (!state.entries.length) {
    statusEl.hidden = false;
    statusEl.textContent = "No entries to vote on yet — check back soon.";
    return;
  }

  entriesEl.hidden = false;
  entriesEl.replaceChildren(...state.entries.map(renderCard));
}

function renderCard(entry) {
  const card = document.createElement("article");
  card.className = "card";
  card.dataset.entryId = String(entry.id);

  const title = document.createElement("h2");
  title.textContent = entry.name;
  card.append(title);

  if (entry.description) {
    const desc = document.createElement("p");
    desc.textContent = entry.description;
    card.append(desc);
  }

  if (entry.votes !== null && entry.votes !== undefined) {
    const count = document.createElement("p");
    count.className = "count";
    count.textContent = `${entry.votes} ${entry.votes === 1 ? "vote" : "votes"}`;
    card.append(count);
  }

  const btn = document.createElement("button");
  btn.type = "button";
  btn.textContent = state.has_voted ? "Voted" : "Vote";
  btn.disabled = state.has_voted || !state.voting_open;
  btn.addEventListener("click", () => castVote(entry.id, btn, card));
  card.append(btn);

  return card;
}

async function castVote(entryId, btn, card) {
  btn.disabled = true;
  btn.textContent = "Saving…";

  try {
    const res = await fetch("/api/vote", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ entry_id: entryId }),
    });
    const data = await res.json().catch(() => ({}));

    if (res.status === 201) {
      state.has_voted = true;
      card.classList.add("voted");
      btn.textContent = "Voted";
      const count = card.querySelector(".count");
      if (count) count.textContent = `${data.votes} ${data.votes === 1 ? "vote" : "votes"}`;
      disableAllButtons();
      announce("Thanks — your vote has been recorded.");
      if (state.results_public) await loadResults();
      return;
    }

    if (res.status === 409) {
      state.has_voted = true;
      btn.textContent = "Already voted";
      disableAllButtons();
      announce("You've already voted.");
      return;
    }

    if (res.status === 403 && data.error === "voting_closed") {
      state.voting_open = false;
      closedEl.hidden = false;
      disableAllButtons();
      btn.textContent = "Voting closed";
      return;
    }

    if (res.status === 429) {
      btn.disabled = false;
      btn.textContent = "Vote";
      announce("Too many attempts — please wait a moment and try again.");
      return;
    }

    throw new Error(data.error || `HTTP ${res.status}`);
  } catch (err) {
    console.error(err);
    btn.disabled = false;
    btn.textContent = "Vote";
    announce("Something went wrong saving your vote. Please try again.");
  }
}

function disableAllButtons() {
  for (const b of entriesEl.querySelectorAll("button")) b.disabled = true;
}

function announce(message) {
  statusEl.hidden = false;
  statusEl.textContent = message;
}

async function loadResults() {
  try {
    const res = await fetch("/api/results", { headers: { accept: "application/json" } });
    if (!res.ok) return;
    const data = await res.json();

    resultsEl.hidden = false;
    resultsList.replaceChildren(
      ...data.results.map((r) => {
        const li = document.createElement("li");
        li.textContent = `${r.name} — ${r.votes} ${r.votes === 1 ? "vote" : "votes"} (${r.share}%)`;
        return li;
      })
    );
    totalEl.textContent = `${data.total_votes} total ${data.total_votes === 1 ? "vote" : "votes"} cast`;
  } catch (err) {
    console.error(err);
  }
}

init();
