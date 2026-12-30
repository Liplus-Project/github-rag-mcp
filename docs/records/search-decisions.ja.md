# 検索の判断の理由

検索・索引の形・再順位付け・集約・関係の軸・応答の形について、今の形を選んだ理由と、採らなかった案を残す。何を満たすかは `docs/requirements/`、部品と約束は [検索の構成](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/system/search-architecture.ja.md) と [保存の構成](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/system/storage-architecture.ja.md) が正であり、このページは要求を持たない。判断が変わったら、変えた変更の中でここも書き換える。

日付や版を書いた測定は、その時の値である。「確かめ直した」と書いた物のほかは、後から確かめ直していない。

## dense と sparse の両方を引く

要求: [検索](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/hybrid-search.ja.md) R-2・R-3

- **目的は、作業の状態を取り戻すことで、語の一致ではない。** `bge-m3` は短い識別子・SHA の断片・固有名詞に弱く、そこを sparse が補う。融合で取りこぼしを減らし、再順位付けで上位の精度を上げる。
- **sparse は D1 の FTS5 にする。** BM25 が入っていて、Worker から普通の表として読める。
- **融合は順位だけを使う。** dense と sparse の点は尺度が違う。k = 60 は Cormack ほか（2009）の値で、Elasticsearch・Vespa・Milvus などの既定でもある（各製品の今の既定は確かめ直していない）。
- **label と assignee は検索の後で絞る。** Vectorize のメタデータの filter は欄どうしの OR を持たず、`label_0 = "bug" OR label_1 = "bug"` を書けない（2026-12-29 に Cloudflare の文書で、`$in` が 1 つの欄の中だけであることを確かめ直した）。欄をまたぐ OR が入れば、個別の欄はそのまま検索前の絞り込みに使える。
- **`doc_path` に索引の枠を使う。** 1 index に 10 個までで（2026-12-29 に確かめ直した）、将来のために空けていた `assignee_1` の枠を回した。directory で絞る検索は、順位付けの前に候補を絞らないと、prefix の外の文書に枠を取られる。
- **path prefix を 64 バイトまでにする。** Vectorize は文字列のメタデータの先頭 64 バイトだけを索引する。

## vector ID

要求: [埋め込みと索引への書き込み](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/embedding-and-indexing.ja.md) R-7、[索引の修復](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/index-repair.ja.md) R-4

- **hash にする。** 平文の `{repo}#doc-{path}` は、長い path で 64 バイトの上限を超えた。2026-04-19 に替えた（`215e2e2`）。
- **旧 ID の vector は別の経路で消す。** 残ると移行前の内容で dense の検索に出て、同じ file の今の行から枠を奪う。64 バイトを超える旧 ID は、書いたときに拒まれていて vector が無いので送らない。

## 全文索引

要求: [全文索引](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/sparse-index.ja.md)

- **tokenizer を 2 つに分ける。** porter は自然言語の語形の違いに、trigram は SHA の断片・CamelCase・file の path の部分一致に向く。
- **`rebuild` を使わない。** FTS5 の `rebuild` は `search_docs` の全行を両方の表に流し、tokenizer ごとの分離を壊す。旧世代の表は、壊れた表を修復で触らないために残してある。
- **分かち書きは Worker でする。** `unicode61` は英数字以外でしか切らないので、仮名と漢字の連なりが 1 token になり、日本語の句では何も当たらなかった。検索が実際には dense だけになっていた。D1 は独自の tokenizer を読み込めない（`tokenize = 'icu'` は `no such tokenizer: icu`）。`Intl.Segmenter` は workerd に入っていて、依存が増えない。
- **索引とクエリに同じ分かち書きを通すことが、正しさの条件である。** 切り方の誤りは両方に同じように出るので、落ちるのは精度だけになる。
- **trigram の側には生のクエリを渡す。** 挿し込んだ空白は部分一致を壊す。

### 長いクエリ

- **全トークンを求める一致だけでは、長いクエリが 0 件になる。** 本番の同じ文書に対する測定で、3 トークンで 3 件、約 12 で 2 件、約 17 で 0 件だった（日付の記録は無い）。自然文の問いはこの長さに入る。日本語は助詞が独立したトークンになるので早く落ちるが、英語でも落ちる。
- **strict の後ろに relaxed を足す。** strict の順位は変わらないので、短いクエリの精度は下がらない。relaxed が見えるのは足りない分だけなので、クエリの長さの閾値も要らない。
- **stopword の一覧を持たない。** よくある語は BM25 の IDF の重みがほぼ 0 にする。
- **「0 件なら OR で引き直す」にしない。** D1 への往復が増え、約 12 トークンで弱い 2 件が返る場合を直さない。
- **読む行が増えて困ったら、`fts5vocab` の IDF で語を減らす。** 手書きの stopword には戻らない。
- **trigram は strict だけにする。** 識別子の部分一致には、この落ち込みが無い。

## 再順位付け

要求: [再順位付け](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/rerank.ja.md)

- **`bge-reranker-base` を使う。** 埋め込みと同じ `env.AI` で呼べて、binding が増えない。Cloudflare の AI Search も 2026-04-16 の時点で同じモデルを再順位付けに使っていた。
- **候補を 50 件までにする。** Workers AI Free の 1 日 10,000 neurons と、よく使われる 50〜75 件の間で決めた。
- **費用の見積もり。** 単価は 100 万 token あたり 283 neurons（2026-12-29 に確かめ直した）。クエリ 30 token と候補 50 件 × 平均 500 token で、埋め込みを含めて 1 検索約 7.5 neurons、1 日約 1,300 検索になる。見積もりであって、実測とは照らしていない。
- **本文は 1 回でまとめて補う。** 分かち書きの前の日本語のクエリでは、全候補が dense だけになり、本文が空のままモデルに渡って一度も採点されなかった。その原因は無くなったが、sparse が拾わない候補は今も本文なしで届く。
- **採点が 1 件も無いときは「適用した」と言わない。** 空の結果を適用と報告していたので、呼び出し側から動いていないことが見えなかった。
- **英語が主のモデルであることを受け入れる。** 日本語の候補では順位の質が下がりうる。多言語の `bge-reranker-v2-m3` や外部の API（Voyage、Cohere）への切り替えは、要ると分かったときに別に決める。
- **diff の入力を path・見出し・patch で組む。** 先頭から切るだけだと、長い commit message が patch を押し出す。取り込みの上限に達した本文は、本当の境目が切れた可能性があるので、組み替えずに先頭から切る。取り込みで失った patch が戻るわけではなく、検索の質が上がったという実測も無い。

## 同一実体の集約

要求: [同一実体の集約](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/entity-aggregation.ja.md)

- **表示の段で畳み、索引には手を加えない。** 2026-08-01 の本番の測定（`top_k: 10`、rrf と再順位付け）で、独立した情報は 10 枠のうち 6 前後だった。`dense_only` では 5 枠のうち 3 枠が同じ file だった。
- **対象で畳み、作業では畳まない。** 同じ対象の版を畳んでも、対象の数は減らない。commit で畳むと、別々の file が 1 枠に隠れる。だから key は path を持ち、commit SHA を持たない。
- **issue とそれを閉じる PR は分けておく。** `Closes #N` の対応は索引に無い。
- **最新の版を代表に固定しない。** 「いつ変わったか」を問うクエリの答えは古い diff であり、固定すると答えが消える。
- **別の repository への写しは畳まない。** 同じと言うには、内容の hash を索引に持つか、path を推測でそろえる必要がある。推測は別の file を畳みうる。写し先が古いなら、その違い自体が情報である。

## 関係の軸

要求: [関係グラフ](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/graph-expansion.ja.md)

- **順位に混ぜず、別の配列で返す。** エッジに重みは無く、順位に混ぜる共通の尺度が無い。以前は `score: 0` で `results` の末尾に置いていて、「0 点と採点された候補」と区別できなかった。点を作るのではなく、混ぜるのをやめた。配列の中では hop の順で足りる。
- **1 つの順位に混ぜると、軸ごとの具合を示す場所が無くなる。** 日本語の句で sparse が 0 件だったことも、`fusion` を片方に切り替えて初めて分かった。
- **抽出は文字列の照合だけにする。** LLM を使わず、同じ本文からは同じエッジが出る。
- **切れた本文からはエッジを作り直さない。** 保存した本文は 8000 文字で切れている。切れた先に節があると、全文から作ったエッジを消してしまう。
- **コメントの行を親の issue / PR につなぐ。** エッジは item に付くので、つながないと、コメントが最上位のときにどのエッジにも届かない。
- **評価は本番で使って見る。** 関連する判断を拾えるかを実際の検索で見る。このための offline の評価の仕組みは作らない。
- **Wiki の判断記録のエッジは残す。** 新しい判断は issue のコメントと `## Related Issues` に残るが、既にある Wiki は読み取り専用で残る。

## 応答の形

要求: [検索](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/hybrid-search.ja.md) R-6〜R-9、[時系列スキャン](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/activity-scan.ja.md)、[本文の取得](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/content-fetch.ja.md)

- **検索のツールは 1 つにし、使い分けは引数で表す。** 旧い `list_recent_activity`・`get_doc_content`・`get_issue_context` は公開していない。前の 2 つは `search` の引数に入れた。`get_issue_context` の最新の集約（linked PR、branch、CI、sub-issue）は廃止し、`gh` か github-webhook-mcp で補う。索引は写しであり、最新の集約を約束できない。
- **本文の取得をツールにしない。** 消した `get_doc_content` を別の名前で戻すことになる。
- **`vector_ids` と `include_content` を 1 つの flag にしない。** 出どころも、上限を置く理由も違う。1 つの約束で 2 つの動きを覆うことになる。
- **`content_truncated` は長さから出す。** 元の長さがちょうど上限の本文も「切れた」と言う。この向きの誤りは読み直し 1 回で済む。逆は、断片を全文として通す。
- **知らない ID があっても、ほかの行を返す。** ID は一度替えたことがあり、また替わりうる。
- **保存した本文は 8000 文字のままにする。** 埋め込みの上限が、保存の上限を兼ねている。文書と Wiki は [文書の全文索引と一致箇所](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/document-full-text.ja.md) が別に全文を持つ。
- **絞り込みの不成立を別の欄で言う。** 短い repository 名や、当たる文書の無い prefix は、「本当に無かった」と同じ形で返る。検索を何度も重ねる agent は、0 件を正常な途中の結果として受け取って先へ進む。
- **確かめるのは 0 件のときだけ。** 1 件でもあれば絞り込みは成立している。path より先に repository を見るのは、誤った repository に対して正しい path まで誤りと言わないためである。
- **既定では絞らず、`repo` を渡す場面をツールの説明に書く。** repository をまたぐ質問が動き続ける必要がある。分かっている repository についての質問なら、呼ぶ側が `repo` を渡す。渡さないと、別の repository のよく似た行が先頭に来ることがある。
- **短い名前を補わない。** 複数の repository に当たるときの決め方が要る。
- **literal のクエリには案内だけを付ける。** 既定の融合では、正解が sparse の 1 位にいても、その文字列を含まない dense の近い行が混ざり、正解を見落とす。結果を変えずに `sparse_only` を勧める。`defaced` のような 16 進の文字だけの英単語には付けない。
- **時間の窓は SQL で切る。** 読んだ後で `until` を当てると、上限が先に新しい側を取り、古い窓は何千行あっても 0 件に見えた。
- **打ち切りを必ず言う。** 「無い」と「読み切れていない」を区別できない道具は、無い欠けを報告し、ある取り込みを見落とす。欠けの再検証で、1 日に 2 度これを踏んだ。
- **`until` だけの指定にも `since` を補う。** 今から 7 日前を使うと、下限が上限より新しい空の窓になる。

## 利用の記録

要求: [検索 feedback memory](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/feedback-memory.ja.md)

- **記録と強化を足したことを、検索の質が上がった根拠にしない。** そう言うには別の評価が要る。

## 一致箇所の抜粋

要求: [文書の全文索引と一致箇所](https://github.com/Liplus-Project/github-rag-mcp/blob/main/docs/requirements/document-full-text.ja.md)

- **全文の trigram の索引は足さない。** code の一致は先頭の索引を補助の票として使い、位置が得られなければそう言う。
- **予算は工学的な初期値である。** 実行環境の CPU や heap に収まることを測った値ではない。
