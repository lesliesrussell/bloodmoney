// The ABCI adapter delegates all execution and commitments to BloodMoney v2.
package main

import (
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"flag"
	"fmt"
	"log"
	"net"
	"os"
	"os/exec"
	"os/signal"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
	"unicode/utf8"

	"github.com/cometbft/cometbft/abci/server"
	abci "github.com/cometbft/cometbft/abci/types"
	cmttypes "github.com/cometbft/cometbft/types"
)

const maxTxBytes = 256 * 1024

type executor struct {
	script  string
	db      string
	genesis string
}

func (e executor) call(ctx context.Context, request any, response any) error {
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	input, err := json.Marshal(request)
	if err != nil {
		return err
	}
	cmd := exec.CommandContext(ctx, "node", "--no-warnings", e.script, e.db, e.genesis)
	cmd.Stdin = bytes.NewReader(input)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	output, err := cmd.Output()
	if err != nil {
		return fmt.Errorf("%w: %s", err, strings.TrimSpace(stderr.String()))
	}
	return json.Unmarshal(output, response)
}

type head struct {
	Network string `json:"network,omitempty"`
	Chain   string `json:"chain"`
	Height  int64  `json:"height"`
	State   string `json:"state"`
	Hash    string `json:"hash"`
}

func stateHash(value string) ([]byte, error) {
	hash, err := hex.DecodeString(value)
	if err != nil || len(hash) != 32 {
		return nil, fmt.Errorf("invalid application state commitment")
	}
	return hash, nil
}

type application struct {
	abci.BaseApplication
	exec    executor
	mu      sync.Mutex
	pending *execution
}

type proposalRequest struct {
	Method    string   `json:"method"`
	Height    int64    `json:"height"`
	Timestamp string   `json:"timestamp"`
	Txs       []string `json:"txs"`
}

type execution struct {
	block    head
	proposal json.RawMessage
	receipts []json.RawMessage
}

func (a *application) preview(ctx context.Context, height int64, timestamp time.Time, txs [][]byte) (execution, error) {
	encoded := make([]string, len(txs))
	for i, tx := range txs {
		if len(tx) > maxTxBytes || !utf8.Valid(tx) {
			return execution{}, fmt.Errorf("invalid transaction bytes at index %d", i)
		}
		encoded[i] = string(tx)
	}
	request := proposalRequest{"preview", height, strconv.FormatInt(timestamp.Unix(), 10), encoded}
	var response struct {
		Proposal  json.RawMessage `json:"proposal"`
		Execution string          `json:"execution"`
	}
	if err := a.exec.call(ctx, request, &response); err != nil {
		return execution{}, err
	}
	var result execution
	if err := json.Unmarshal(response.Proposal, &result.block); err != nil {
		return result, err
	}
	result.proposal = response.Proposal
	var blockExecution struct {
		Receipts []json.RawMessage `json:"receipts"`
	}
	if err := json.Unmarshal([]byte(response.Execution), &blockExecution); err != nil {
		return result, err
	}
	result.receipts = blockExecution.Receipts
	return result, nil
}

func (a *application) getHead(ctx context.Context) (head, error) {
	var result head
	err := a.exec.call(ctx, map[string]string{"method": "info"}, &result)
	return result, err
}

func (a *application) Info(ctx context.Context, _ *abci.RequestInfo) (*abci.ResponseInfo, error) {
	current, err := a.getHead(ctx)
	if err != nil {
		return nil, err
	}
	info := &abci.ResponseInfo{Data: "BloodMoney", Version: "2", AppVersion: 2, LastBlockHeight: current.Height}
	if current.Height > 0 {
		info.LastBlockAppHash, err = stateHash(current.State)
	}
	return info, err
}

func (a *application) InitChain(ctx context.Context, req *abci.RequestInitChain) (*abci.ResponseInitChain, error) {
	var config struct {
		BloodMoneyChain string `json:"bloodmoney_chain"`
	}
	if err := json.Unmarshal(req.AppStateBytes, &config); err != nil {
		return nil, err
	}
	current, err := a.getHead(ctx)
	if err != nil {
		return nil, err
	}
	if req.InitialHeight != 1 || req.ChainId != current.Network || config.BloodMoneyChain != current.Chain || current.Height != 0 {
		return nil, fmt.Errorf("CometBFT genesis does not match the BloodMoney genesis or initial height")
	}
	hash, err := stateHash(current.State)
	return &abci.ResponseInitChain{AppHash: hash}, err
}

func (a *application) CheckTx(ctx context.Context, req *abci.RequestCheckTx) (*abci.ResponseCheckTx, error) {
	if len(req.Tx) > maxTxBytes || !utf8.Valid(req.Tx) {
		return &abci.ResponseCheckTx{Code: 1, Log: "Invalid transaction bytes"}, nil
	}
	var result struct{}
	if err := a.exec.call(ctx, map[string]string{"method": "check", "tx": string(req.Tx)}, &result); err != nil {
		return &abci.ResponseCheckTx{Code: 1, Log: err.Error()}, nil
	}
	return &abci.ResponseCheckTx{}, nil
}

func (a *application) PrepareProposal(ctx context.Context, req *abci.RequestPrepareProposal) (*abci.ResponsePrepareProposal, error) {
	var candidates []string
	var size int64
	for _, tx := range req.Txs {
		if len(candidates) == 64 {
			break
		}
		if len(tx) > maxTxBytes || !utf8.Valid(tx) {
			continue
		}
		txSize := cmttypes.ComputeProtoSizeForTxs([]cmttypes.Tx{tx})
		if size+txSize > req.MaxTxBytes {
			break
		}
		size += txSize
		candidates = append(candidates, string(tx))
	}

	var result struct{ Txs []string }
	if err := a.exec.call(ctx, proposalRequest{"prepare", req.Height, strconv.FormatInt(req.Time.Unix(), 10), candidates}, &result); err != nil {
		return nil, err
	}
	txs := make([][]byte, len(result.Txs))
	for i, tx := range result.Txs {
		txs[i] = []byte(tx)
	}
	return &abci.ResponsePrepareProposal{Txs: txs}, nil
}

func (a *application) ProcessProposal(ctx context.Context, req *abci.RequestProcessProposal) (*abci.ResponseProcessProposal, error) {
	if _, err := a.preview(ctx, req.Height, req.Time, req.Txs); err != nil {
		return &abci.ResponseProcessProposal{Status: abci.ResponseProcessProposal_REJECT}, nil
	}
	return &abci.ResponseProcessProposal{Status: abci.ResponseProcessProposal_ACCEPT}, nil
}

func (a *application) FinalizeBlock(ctx context.Context, req *abci.RequestFinalizeBlock) (*abci.ResponseFinalizeBlock, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.pending != nil {
		return nil, fmt.Errorf("previous finalized block is awaiting commit")
	}
	result, err := a.preview(ctx, req.Height, req.Time, req.Txs)
	if err != nil {
		return nil, err
	}
	hash, err := stateHash(result.block.State)
	if err != nil {
		return nil, err
	}
	if len(result.receipts) != len(req.Txs) {
		return nil, fmt.Errorf("execution receipt count differs from finalized transaction count")
	}
	txs := make([]*abci.ExecTxResult, len(req.Txs))
	for i, data := range result.receipts {
		var receipt struct{ Error *string }
		if err := json.Unmarshal(data, &receipt); err != nil {
			return nil, err
		}
		tx := &abci.ExecTxResult{Data: data}
		if receipt.Error != nil {
			tx.Code = 1
			tx.Log = *receipt.Error
		}
		txs[i] = tx
	}
	a.pending = &result
	return &abci.ResponseFinalizeBlock{AppHash: hash, TxResults: txs}, nil
}

func (a *application) Commit(ctx context.Context, _ *abci.RequestCommit) (*abci.ResponseCommit, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.pending == nil {
		return nil, fmt.Errorf("no finalized block is awaiting commit")
	}
	var current head
	request := map[string]any{"method": "commit", "proposal": a.pending.proposal}
	if err := a.exec.call(ctx, request, &current); err != nil {
		return nil, err
	}
	if current.Height != a.pending.block.Height || current.State != a.pending.block.State || current.Hash != a.pending.block.Hash {
		return nil, fmt.Errorf("committed block differs from finalized block")
	}
	a.pending = nil
	return &abci.ResponseCommit{}, nil
}

func (a *application) Query(ctx context.Context, req *abci.RequestQuery) (*abci.ResponseQuery, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	current, err := a.getHead(ctx)
	if err != nil {
		return nil, err
	}
	response := &abci.ResponseQuery{Height: current.Height}
	if req.Prove || (req.Height != 0 && req.Height != current.Height) {
		response.Code, response.Log = 1, "Only current committed state is available without proofs"
		return response, nil
	}
	if req.Path == "/head" {
		response.Value, err = json.Marshal(current)
		return response, err
	}
	request := map[string]string{}
	if account, ok := strings.CutPrefix(req.Path, "/account/"); ok {
		request["method"], request["account"] = "account", account
	} else if account, ok := strings.CutPrefix(req.Path, "/registration/"); ok {
		request["method"], request["account"] = "registration", account
	} else if id, ok := strings.CutPrefix(req.Path, "/receipt/"); ok {
		request["method"], request["id"] = "receipt", id
	} else {
		response.Code, response.Log = 1, "Unknown query path"
		return response, nil
	}
	var result struct{ Value string }
	if err := a.exec.call(ctx, request, &result); err != nil {
		response.Code, response.Log = 1, err.Error()
		return response, nil
	}
	response.Value = []byte(result.Value)
	return response, nil
}

func main() {
	listen := flag.String("listen", "127.0.0.1:26658", "ABCI listen address")
	script := flag.String("script", "tools/consensus-app.mjs", "Path to the BloodMoney executor bridge")
	db := flag.String("db", "", "SQLite application database")
	genesis := flag.String("genesis", "", "Signed BloodMoney genesis")
	flag.Parse()
	host, _, err := net.SplitHostPort(*listen)
	if err != nil || host != "127.0.0.1" || *db == "" || *genesis == "" {
		log.Fatal("supply -listen 127.0.0.1:PORT, -db, and -genesis")
	}
	app := &application{exec: executor{script: *script, db: *db, genesis: *genesis}}
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	if _, err := app.getHead(ctx); err != nil {
		log.Fatal(err)
	}
	service, err := server.NewServer("tcp://"+*listen, "socket", app)
	if err != nil {
		log.Fatal(err)
	}
	if err := service.Start(); err != nil {
		log.Fatal(err)
	}
	log.Printf("BloodMoney ABCI listening on %s", *listen)
	<-ctx.Done()
	if err := service.Stop(); err != nil {
		log.Println(err)
	}
}
