(() => {
  function createDraft(options = {}) {
    const entries = new Map();
    const storage = options.storage || (() => { try { return globalThis.localStorage; } catch { return null; } })();
    let selected = null;
    let currentView = null;
    const keyFor = (caseId, view) => `riskmind-question:${caseId}:${view.sessionId}:${view.request.id}`;
    const notify = () => options.onChange?.();
    function persist(entry) {
      try { storage?.setItem(entry.key, JSON.stringify(entry.answers)); } catch {}
    }
    function getState() {
      return { caseId: selected?.caseId || null, view: currentView, key: selected?.key || null, answers: { ...(selected?.answers || {}) }, submitting: Boolean(selected?.submission), submitted: Boolean(selected?.submitted), error: selected?.error || "" };
    }
    return {
      getState,
      select(caseId, view) {
        currentView = view || null;
        if (!caseId || !view?.request || view.request.status === "cancelled") { selected = null; return getState(); }
        const key = keyFor(caseId, view);
        if (!entries.has(key)) {
          let answers = {};
          try {
            const saved = JSON.parse(storage?.getItem(key) || "{}");
            if (saved && typeof saved === "object" && !Array.isArray(saved)) answers = saved;
          } catch {}
          entries.set(key, { key, caseId, sessionId: view.sessionId, requestId: view.request.id, answers, submission: null, submitted: false, error: "" });
        }
        selected = entries.get(key);
        if (view.request.status === "answered") {
          selected.answers = { ...view.request.answers };
          selected.submitted = true;
          selected.error = "";
          try { storage?.removeItem(key); } catch {}
        }
        return getState();
      },
      setAnswer(id, value) {
        if (!selected || selected.submitted || selected.submission || !currentView.request.questions.some((question) => question.id === id)) return;
        selected.answers[id] = String(value);
        selected.error = "";
        persist(selected);
        notify();
      },
      submit(send) {
        const entry = selected;
        if (!entry || entry.submitted) return Promise.resolve({ status: "submitted" });
        if (entry.submission) return entry.submission;
        const questions = currentView.request.questions;
        if (questions.some((question) => !String(entry.answers[question.id] || "").trim())) {
          entry.error = "请先回答所有问题。"; notify();
          return Promise.resolve({ status: "invalid" });
        }
        const answers = Object.fromEntries(questions.map((question) => [question.id, String(entry.answers[question.id]).trim()]));
        entry.submission = Promise.resolve().then(() => send(entry.caseId, entry.requestId, { sessionId: entry.sessionId, answers })).then((response) => {
          entry.submitted = true; entry.error = "";
          try { storage?.removeItem(entry.key); } catch {}
          return { status: "submitted", response };
        }).catch((error) => {
          entry.error = error?.message || String(error);
          return { status: "failed", error: entry.error };
        }).finally(() => { entry.submission = null; notify(); });
        notify();
        return entry.submission;
      },
    };
  }

  function createCard(draft, onSubmit) {
    const snapshot = draft.getState();
    const request = snapshot.view.request;
    const element = document.createElement("form");
    element.className = "ask-card";
    element.setAttribute("role", "dialog");
    element.setAttribute("aria-modal", "false");
    element.setAttribute("aria-label", "回答 Agent 的问题");
    const body = document.createElement("div"); body.className = "ask-body";
    element.appendChild(body);
    if (request.context) {
      const context = document.createElement("p"); context.className = "ask-context"; context.textContent = request.context;
      context.id = `ask-context-${request.id}`;
      element.setAttribute("aria-describedby", context.id);
      body.appendChild(context);
    }
    const fields = request.questions.map((question) => {
      const field = document.createElement("fieldset"); field.className = "ask-question";
      const legend = document.createElement("legend"); legend.textContent = question.question;
      field.appendChild(legend);
      const radios = [];
      if (question.options?.length) {
        const choices = document.createElement("div"); choices.className = "ask-options";
        for (const option of question.options) {
          const label = document.createElement("label"); label.className = "ask-option";
          const radio = document.createElement("input"); radio.type = "radio";
          radio.name = `ask-${request.id}-${question.id}`; radio.value = option;
          radio.addEventListener("change", () => draft.setAnswer(question.id, option));
          const text = document.createElement("span"); text.textContent = option;
          label.append(radio, text); choices.appendChild(label); radios.push(radio);
        }
        field.appendChild(choices);
      }
      const input = document.createElement("textarea"); input.rows = question.options?.length ? 1 : 2; input.maxLength = 4000;
      input.setAttribute("aria-label", question.question);
      input.placeholder = question.options?.length ? "或者，输入你的想法…" : "输入你的回答…";
      input.addEventListener("input", () => draft.setAnswer(question.id, input.value));
      field.appendChild(input); body.appendChild(field);
      return { question, input, radios };
    });
    const footer = document.createElement("div"); footer.className = "ask-footer";
    const feedback = document.createElement("span"); feedback.className = "ask-feedback";
    feedback.setAttribute("role", "status"); feedback.setAttribute("aria-live", "polite");
    const button = document.createElement("button"); button.type = "submit"; button.className = "ask-submit";
    footer.append(feedback, button); element.appendChild(footer);
    element.addEventListener("submit", (event) => { event.preventDefault(); onSubmit(); });
    function update() {
      const state = draft.getState();
      if (state.key !== snapshot.key) return;
      element.classList.toggle("is-submitted", state.submitted);
      for (const { question, input, radios } of fields) {
        const answer = state.answers[question.id] || "";
        const customAnswer = radios.some((radio) => radio.value === answer) ? "" : answer;
        if (input.value !== customAnswer) input.value = customAnswer;
        input.disabled = state.submitting || state.submitted;
        for (const radio of radios) { radio.checked = radio.value === state.answers[question.id]; radio.disabled = input.disabled; }
      }
      const paused = ["paused", "pausing"].includes(state.view.status);
      button.textContent = state.submitting ? "正在提交…" : paused ? "保存回答" : "提交并继续";
      button.disabled = state.submitting || state.submitted;
      button.hidden = state.submitted;
      feedback.classList.toggle("is-error", Boolean(state.error));
      feedback.textContent = state.error || (state.submitted ? paused ? "回答已保存，点击继续即可接着执行。" : state.view.status === "failed" ? "回答已保存，点击继续重试。" : "回答已保存，正在继续…" : "");
    }
    update();
    return { element, update, key: snapshot.key };
  }
  globalThis.RiskMindAgentInteractions = { createDraft, createCard };
})();
