// Synthetic fixtures modeled on Reddit's server-rendered ("shreddit") markup.

export const CHALLENGE_PAGE = `<!DOCTYPE html><html><head><title>Reddit</title>
<script nonce="n">document.addEventListener("DOMContentLoaded",async function(){var e=document.forms[0],n=(e.onsubmit=function(t){return!0},await(async e=>e+e)("abc123"));e.elements.namedItem("solution").value=n,e.requestSubmit()},{once:!0});</script>
</head><body><main><form hidden method="GET" action="/r/t/comments/1/x/">
  <input type="hidden" name="solution" />
  <input type="hidden" name="js_challenge" value="1"/>
  <input type="hidden" name="jsc_token" value="tok"/>
  <input type="hidden" name="jsc_orig_r" value=""/>
</form></main></body></html>`

function comment(
  id: string,
  depth: number,
  author: string,
  score: number,
  body: string,
  kids = '',
) {
  return `<shreddit-comment author="${author}" thingId="t1_${id}" depth="${depth}" score="${score}">
    <details><summary><div slot="commentMeta">meta</div></summary>
      <div slot="comment"><div id="t1_${id}-post-rtjson-content" dir="auto">
        <p>
          ${body}
        </p>
      </div></div>
      ${kids}
    </details>
  </shreddit-comment>`
}

export const POST_PAGE = `<html><head><title>A post : r/t</title></head><body>
<shreddit-post id="t3_1" permalink="/r/t/comments/1/x/" post-title="A &quot;post&quot; title"
  author="op" score="42" comment-count="9" subreddit-prefixed-name="r/t"
  content-href="https://example.com/article" post-type="link">
  <div slot="title">A post title</div>
  <div slot="post-media-container"><div property="schema:articleBody">Preview card text</div></div>
  <shreddit-post-text-body slot="text-body"><div slot="text-body">
    <div id="t3_1-post-rtjson-content" property="schema:articleBody">
      <p>
        First paragraph with a <a href="https://example.com/doc">link</a>.
      </p>
      <pre><code>  indented code
line two</code></pre>
    </div>
    <button id="t3_1-read-more-button"><span>Read more</span></button>
  </div></shreddit-post-text-body>
</shreddit-post>
${comment('a', 0, 'alice', 11, 'Top comment.', comment('b', 1, 'bob', 2, 'A reply.'))}
${comment('c', 0, '', 1, 'Orphaned.')}
</body></html>`

export const LISTING_PAGE = `<html><body>
<shreddit-post permalink="/r/t/comments/1/first/" post-title="First" author="a" score="5" comment-count="3"></shreddit-post>
<shreddit-post permalink="/r/t/comments/2/second/" post-title="Second" author="b" score="-1" comment-count="0"></shreddit-post>
<faceplate-partial slot="load-after" id="partial-more-posts-x" loading="programmatic" src="/svc/shreddit/community-more-posts/best/?after=dDNfMg%3D%3D&amp;name=t" method="GET"></faceplate-partial>
</body></html>`
