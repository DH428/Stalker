const request = require('request');
const ytdl = require('ytdl-core');
const fs = require('fs');
const path = require("path");
const spawner = require('child_process');
const express = require("express");
// const psTree = require('ps-tree');

const args = process.argv.slice(2);
const verbose = args.includes('-v') || args.includes('--verbose');

let debug_log_path = "logs";
let cookie_path = "cookie.txt";
let bot_cookie_path = "bot_cookie.txt";
let downloader_file = "downloader.js"; //contains the script to download streams, subprocess calls this with parameters
let channel_list_file = "channels.txt";

class YTC{
    constructor(url_channel, high_prio=false){
        this.url_channel = url_channel;
        this.url_latest_vid;
        this.channel_name;

        this.high_prio = high_prio; //high prio vods will be deleted much later
        this.sleep_time = 0; //changes depending on vid status (no vid/sceduled/live) in sec
        this.video_details = {}; //updated by getYTInfo()

        this.vod_path; //... well its the path where the vods will be saved

        this.subprocess = false; //used as refference to the downloading subprocess for monitoring

        this.first_run = true;

        this.flatline = false; //"kills" object if true

        this.currently_correcting = [];

        this.log_messages = {};
        this.log_limit = 10;

        this.open_conn_query_count = 0; //open video details query count
        this.active_subprocss_count = 0; //running subprocesses

        this.vod_threshold_percent = 10; //size difference between corrected and recorded vod in percent, if greater, warning in log and no deletion of raw recording

        this.channel_id = "";

        this.checked_with_holodex = false;
        this.video_list = [];

        this.timeout = 30000;
        this.true_sleep = this.timeout;

        this.main();
    }

    //timeout, pause ... idk ... just give the logic some rest, ok?
    async sleep(t) { //t in sec
        let rng_jitter = Math.round(Math.random() * 20);
        this.true_sleep = (t+rng_jitter)*1000;
        await new Promise(resolve => setTimeout(resolve, this.true_sleep)); //ms -> sec
    }

    //interpretes filecontent as cookie, hopefully u didnt mess it up, usually if the cookie is incorrect, youtube will ignore it ... i think, just copy paste it from browser dev tools
    readCookie(path, dl=false){
        //lazy, using another dl prog
        if(dl){
            if (!fs.existsSync("cookied.txt")) {
                try{
                    fs.writeFileSync("cookied.txt", "");
                }catch(e){
                    logger(`can't create cookie (${e})`, this.channel_name, "ERROR", this);
                }

                return false;
            }

            return "./cookied.txt";
        }

        //a cookie for a cookie ... u consent for cookie placement from youtube, if cookie is missing you will be shown an "accept cookies" template, thats what this pseudo_cookie garbage is for
        let pseudo_cookie = `CONSENT=YES+srp.gws-20230608-0-RC1.de+FX+${Math.floor(Math.random()*(999-100+1)+100)}`; //not sure why i need some 3 digit rng number ... but idc

        //i assume that, if channel is important/high_prio, additional content was purchased -> no user cookie, no special content
        //got a lot of unskippable ads after using this script for a bit, im sure youtube tracks activity and we dont want youtube to notice us right?
        if(!this.high_prio){
            try{
                let bot_file_content = fs.readFileSync(bot_cookie_path, 'utf8');

                if(!bot_file_content || !bot_file_content.length){
                    return pseudo_cookie;
                }

                return bot_file_content;
            }catch(e){
                return pseudo_cookie;
            }
        }

        try{
            let file_content = fs.readFileSync(path, 'utf8');

            if(!file_content){
                return pseudo_cookie;
            }

            return file_content;
        }catch(e){
            try{
                fs.writeFileSync(path, "");
                logger(`'${path}' created, to access purchased content, copy paste your yt cookie in there`, this.channel_name, "INFO", this);
            }catch(e){
                logger(`can't create cookie file in '${path}'`, this.channel_name, "WARNING", this);
            }

            return pseudo_cookie;
        }
    }

    //returns first (usually the latest/main video is the first match) yt video link found in the provided html body
    awesomeCrawler(html, with_members_content=false){
        const crawl = require("./modules/awesomeCrawler");
        let crawl_resp = crawl(html, with_members_content);

        this.channel_id = crawl_resp["channel_id"];

        return crawl_resp;
    }

    //recorded livestreams don't have any headers/footers (i think) and most of the players can't do shit witout them (bless vlc), this basically copies the vod and (thanks to smort) ffmpeg adds the missing stuff
    async fixRecordedStreams(){
        let recorded_vod_path = this.vod_path + "/recorded/";

        fs.readdir(recorded_vod_path, (err, files) => {
            if(err){
                logger(`can't read directory '${recorded_vod_path}'`, this.channel_name, "ERROR", this);
            }else{
                files.forEach((file_name) => {
                    let file_path = recorded_vod_path + file_name; //to the "recorded" dir

                    if(fs.existsSync(file_path) && fs.statSync(file_path).size <= 1){
                        logger(`removing empty file '${file_path}'`, this.channel_name, "", this);
                        try{
                            fs.unlinkSync(file_path);
                        }catch(e){
                            logger(`can't remove '${file_path}', error: '${err}'`, this.channel_name, "ERROR", this);
                        }
                    }else{
                        logger(`spawning corrector for '${file_name}'`, this.channel_name, "", this);

                        let full_vod_path = this.vod_path + "/" + file_name; //dest of corrected vod

                        let show_info_corrected_vod_title_exists = true;
                        let nc = 0;

                        while(fs.existsSync(full_vod_path)){
                            if(show_info_corrected_vod_title_exists){
                                logger(`'${full_vod_path}' already exists, renaming ... `, this.channel_name, "", this);
                                show_info_corrected_vod_title_exists = false;
                            }

                            if(nc > 1000){
                                logger(`'${full_vod_path}' is acting SUS ඞ, no available names in given range found (${this.vod_path}/${file_name})`, this.channel_name, "ERROR", this);
                                return;
                            }

                            nc += 1;
                            full_vod_path = `${this.vod_path}/${file_name.split(".")[0]} ${nc}.mp4`;
                        }

                        if(!show_info_corrected_vod_title_exists){
                            logger(`successfully renamed to '${full_vod_path}' (${this.vod_path}/${file_name})`, this.channel_name, "", this);
                        }

                        if(this.currently_correcting.hasOwnProperty(file_name)){
                            logger(`corrector for '${file_name}' already working ...`, this.channel_name, "", this);
                            return;
                        }

                        this.currently_correcting[file_name] = true;
                        let corrector = spawner.spawn("ffmpeg", ["-err_detect", "ignore_err", "-i", file_path, "-c", "copy", full_vod_path, "-n"]);

                        corrector.stdout.setEncoding('utf8');
                        corrector.stdout.on('data', function(data) {
                            logger(`'${file_name}' stdout: ${data}`, "corrector_output",  "", this);
                        });

                        corrector.stderr.setEncoding('utf8');
                        corrector.stderr.on('data', function(data) {
                            logger(`'${file_name}' !! stderr: ${data}`, "corrector_output",  "", this);
                        });

                        corrector.on('message', (message) => {
                            logger(`corrector threw message: '${message}' (${file_name})`, this.channel_name,  "", this);
                        });

                        corrector.on('data', (data) => {
                            logger(`corrector threw data?: '${data}' (${file_name})`, this.channel_name,  "", this);
                        });

                        corrector.on('error', (err) => {
                            logger(`corrector threw error: '${err}' (${file_name})`, this.channel_name, "ERROR", this);

                            try{
                                corrector.kill();
                            }catch(e){
                                logger(`corrector could't be killed (${e})`, this.channel_name,  "", this);
                            }

                            if(this.currently_correcting.hasOwnProperty(file_name)){
                                delete this.currently_correcting[file_name];
                            }
                        });

                        corrector.on('close', (code, sig) => {
                            let defect_vods_path = this.vod_path + "/defect";

                            if(!fs.existsSync(defect_vods_path)){
                                try{
                                    fs.mkdirSync(defect_vods_path);
                                    logger(`'${defect_vods_path}' dir was created`, this.channel_name,  "", this);
                                }catch(e){
                                    logger(`couldn't create dir '${defect_vods_path}' (${e})`, this.channel_name, "ERROR", this);
                                }
                            }

                            if(code){
                                logger(`corrector finished with errors for '${file_path}' (code: ${code} sig: ${sig})`, this.channel_name, "ERROR", this);

                                try{
                                    fs.renameSync(file_path, defect_vods_path + "/" + file_name);
                                    logger(`moved file from '${full_vod_path}' to '${defect_vods_path + "/" + file_name}' successfully`, this.channel_name,  "", this);
                                }catch(e){
                                    logger(`couldn't move file from '${full_vod_path}' to '${defect_vods_path + "/" + file_name}' (${e})`, this.channel_name, "WARNING", this);
                                }
                            }else{
                                logger(`corrector finished for '${file_path}'`, this.channel_name,  "", this);

                                let percent_size_dif = 100 - 100*fs.statSync(full_vod_path).size/fs.statSync(file_path).size;

                                if(percent_size_dif > this.vod_threshold_percent){
                                    logger(`filesize diff (${percent_size_dif.toFixed(2)}%) detected for '${full_vod_path}' (${fs.statSync(full_vod_path).size}) and '${file_path}' (${fs.statSync(file_path).size})`, this.channel_name,  "", this);

                                    try{
                                        fs.renameSync(file_path, defect_vods_path + "/" + file_name);
                                        logger(`moved file from '${full_vod_path}' to '${defect_vods_path + "/" + file_name}' successfully`, this.channel_name,  "", this);
                                    }catch(e){
                                        logger(`couldn't move file from '${full_vod_path}' to '${defect_vods_path + "/" + file_name}' (${e})`, this.channel_name, "WARNING", this);
                                    }
                                }else{
                                    logger(`deleting '${file_path}'`, this.channel_name,  "", this);
                                    try{
                                        fs.unlinkSync(file_path);
                                    }catch(e){
                                        logger(`can't delete '${file_path}' (${e})`, this.channel_name, "WARNING", this);
                                    }
                                }
                            }

                            if(this.currently_correcting.hasOwnProperty(file_name)){
                                delete this.currently_correcting[file_name];
                            }
                        });

                        // corrector.on('exit', (code) => {
                        //     logger(`corrector exited with code ${code}`,  "", this);
                        // });
                    }
                });
            }
        });
    }

    //like awesomeCrawler ... but better ... i think ... returns url of the latest vod/stream from provided community tab body
    returnLatestComVid(html){
        const crawl = require("./modules/returnLatestComVid");
        let crawl_resp = crawl(html);

        return crawl_resp;
    }

    getWebPage(url_channel){
        return new Promise((resolve) => {
            request({
                url: url_channel,
                headers: {
                    'cookie': this.readCookie(cookie_path),
                    'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
                    'accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
                    'accept-language': 'en-US,en;q=0.9',
                    'accept-encoding': 'identity'
                },
                timeout: this.timeout,
                gzip: false,
                followRedirect: true,
                followAllRedirects: true
            }, (err, response, body) => {
                if(!err && response && (response.statusCode < 200 || response.statusCode >= 400)){
                    err = new Error(`HTTP ${response.statusCode} ${response.statusMessage || ''}`.trim());
                }

                resolve({
                    "body": body,
                    "response": response,
                    "error": err
                });
            });
        });
    }

    //returns a yt link of the latest video on channel, false if crawler didn't found a video (prob wrong page or no connectiont)
    async getLatestVidUrl(url_channel, com_post=false){
        let c = 1;
        let sleep_time = 10;
        let vid_url = false;

        while(true){
            // let response = await this.getWebPage(url_channel + (com_post ? "/membership" : "/streams"));
            let response = await this.getWebPage(url_channel + "/streams");

            if(response.body && !response.error){
                // let crawler_resp = com_post ? this.returnLatestComVid(response.body) : this.awesomeCrawler(response.body);
                let crawler_resp = this.awesomeCrawler(response.body, com_post);

                if(crawler_resp.error){
                    logger(`failed to extract ${com_post ? "members " : ""}url from '${(this.channel_name || url_channel)}' (${crawler_resp.error})`, this.channel_name || "", "WARNING", this);
                    c++;
                }

                if(crawler_resp.data && !crawler_resp.error){
                    vid_url = crawler_resp.data;
                }

                if(crawler_resp.channel_name && !this.channel_name){
                    this.channel_name = crawler_resp.channel_name.replace(/\\|\/|:|\*|\?|"|'|<|>|\|/g, "_").trim();
                }

                if(vid_url
                    || (this.channel_name && com_post)
                    || !crawler_resp.error
                    || (com_post && !crawler_resp.data && !crawler_resp.error)){
                    return vid_url ? "https://youtube.com/watch?v=" + vid_url : false;
                }
            }

            if(response.error){
                logger(`connection to '${url_channel}' failed' (${response.error})`, this.channel_name || "", "WARNING", this);
                c++;
            }

            if(c%50 == 0){
                logger(`--> !!! '${(this.channel_name || url_channel)}' sussy stuff here, can't get shit, pls halp !!! <---`, this.channel_name || "", "ERROR", this);
                sleep_time = 600;
            }

            await this.sleep(sleep_time);
        }
    }

    //returns vid info object
    async getYTInfo(url){
        let cache;
        let data;
        let c = 0;
        let sleep_time = 10;
        let prev_url = url;

        while(true){
            if(this.flatline || !url){
                return [];
            }

            data = {
                requestOptions:{
                    headers:{
                        cookie: this.readCookie(cookie_path)
                    }
                }
            };

            try{
                cache = await ytdl.getBasicInfo(url, data);
                break;

                // if(cache["videoDetails"]["title"]){
                //     break;
                // }

                // logger(`getInfo returned no videoDetails '${url}' (${cache})`, this.channel_name || "", "WARNING", this);
            }catch(e){
                logger(`failed to get latest data of '${url}' (${e})`, this.channel_name || "", "WARNING", this);
            }

            //prevents infinite loop, if vod get privated/deleted/unavailable
            if((c+1)%10 == 0){
                logger(`too many retries, while trying to get latest vod info of '${url}', getting new latest vod url instead`, this.channel_name || "", "ERROR", this);
                this.url_latest_vid = await this.getLatestVidUrl(this.url_channel, this.high_prio);
                url = this.url_latest_vid;
            }
            c++;

            await this.sleep(sleep_time);
        }

        if(c){
            logger(`successfully retrieved vod info of '${url}'${url != prev_url ? ` (failed url: '${prev_url}')` : ""} after ${c} retries`, this.channel_name,  "", this);
        }

        //bacause of some special chars in the name, it created a funni folder/path and broke my windows ... it was fixable but unnecessary ..
        cache["videoDetails"]["ownerChannelName"] = cache["videoDetails"]["ownerChannelName"].replace(/\\|\/|:|\*|\?|"|'|<|>|\|/g, "_").trim();
        cache["videoDetails"]["ownerChannelName"] = cache["videoDetails"]["ownerChannelName"] || "empty_string";

        cache["videoDetails"]["title"] = cache["videoDetails"]["title"].replace(/\\|\/|:|\*|\?|"|'|<|>|\|/g, "_").trim();
        cache["videoDetails"]["title"] = (cache["videoDetails"]["title"] + " [" + (cache["videoDetails"]["videoId"] || "empty_video_id") + "]") || "empty_string";


        this.open_conn_query_count--;
        return cache["videoDetails"]; //dont need more, crucial info is in "videoDetails"
    }

    //depending on posts in community tab and videos tab, updates this.url_latest_vid and this.video_details accordingly
    async getLatestVidInfo(url_channel, og_yt=false){
        //st (st from 1st (idk why, give me some break)) will always return a vod/stream link -> st will be prioritized
        let st_latest_vid = await this.getLatestVidUrl(url_channel, this.high_prio);
        let st_vid_info = [];

        if(st_latest_vid){
            st_vid_info = await this.getYTInfo(st_latest_vid);

            if(!this.channel_name){
                try{
                    this.channel_name = st_vid_info["ownerChannelName"];
                }catch{}
            }
        }

        // if(this.channel_name && await this.getLatestVidInfoV2()){
        //     return;
        // }

        // this.checked_with_holodex = false;

        //some stuff doesnt have basic infos idk why, just filling with some dummy values,
        //so that it won't crash while trying to access undefined stuff
        try{
            st_vid_info["liveBroadcastDetails"]["isLiveNow"];
        }catch{
            st_vid_info["liveBroadcastDetails"] = {"isLiveNow":false, "startTimestamp":"2000-01-01T00:00:00+00:00", "endTimestamp":"2000-01-01T00:00:00+00:00"};
        }

        if(!st_vid_info["title"]){
            st_vid_info["title"] = "no_vods_fonund"
        }

        if(st_vid_info["liveBroadcastDetails"]["isLiveNow"]){
            this.url_latest_vid = st_latest_vid;
            this.video_details = st_vid_info;
            return;
        }

        //low priority -> no cookie -> no purchased extra content
        if(!this.high_prio){
            this.url_latest_vid = st_latest_vid;
            this.video_details = st_vid_info;
            return;
        }

        //(again nd for 2nd and i still dont know why i named it like this)
        // let nd_latest_vid = await this.getLatestVidUrl(url_channel, true); // latest community tab vod/stream or false if nothing found
        // let nd_vid_info = nd_latest_vid ? await this.getYTInfo(nd_latest_vid) : false;

        let nd_latest_vid = st_vid_info;
        let nd_vid_info = st_latest_vid;

        if(!nd_latest_vid){
            this.url_latest_vid = st_latest_vid;
            this.video_details = st_vid_info;
            return;
        }

        if(typeof nd_vid_info["liveBroadcastDetails"] === "undefined"){
            this.url_latest_vid = st_latest_vid;
            this.video_details = st_vid_info;
            return;
        }

        if(typeof nd_vid_info["liveBroadcastDetails"]["startTimestamp"] === "undefined"){
            nd_vid_info["liveBroadcastDetails"]["startTimestamp"] = false; //new Date(new Date().getTime()-1*60000).toISOString();
            nd_vid_info["liveBroadcastDetails"]["endTimestamp"] = false;

            if(typeof nd_vid_info["liveBroadcastDetails"]["isLiveNow"] === "undefined"){
                nd_vid_info["liveBroadcastDetails"]["isLiveNow"] = false;
            }

            this.url_latest_vid = nd_latest_vid;
            this.video_details = nd_vid_info;
            return;
        }

        if(nd_vid_info["liveBroadcastDetails"]["isLiveNow"]){
            this.url_latest_vid = nd_latest_vid;
            this.video_details = nd_vid_info;
            return;
        }

        let time_now_unix = Math.floor(new Date().getTime()/1000);
        let st_start_unix = Math.floor(new Date(st_vid_info["liveBroadcastDetails"]["startTimestamp"]).getTime()/1000);
        let nd_start_unix = Math.floor(new Date(nd_vid_info["liveBroadcastDetails"]["startTimestamp"]).getTime()/1000);

        //prioritize st if nd is in past
        if(time_now_unix > nd_start_unix + 3600){
            this.url_latest_vid = st_latest_vid;
            this.video_details = st_vid_info;
            return;
        }

        //both timestamps are in future, choosing smaller positive (in future) delta time value
        if(st_start_unix - time_now_unix < nd_start_unix - time_now_unix && st_start_unix > time_now_unix && nd_start_unix > time_now_unix){
            this.url_latest_vid = st_latest_vid;
            this.video_details = st_vid_info;
            return;
        }else if(nd_start_unix - time_now_unix < st_start_unix - time_now_unix && st_start_unix > time_now_unix && nd_start_unix > time_now_unix){
            this.url_latest_vid = nd_latest_vid;
            this.video_details = nd_vid_info;
            return;
        }

        //one future timesamp
        if(st_start_unix > time_now_unix){
            this.url_latest_vid = st_latest_vid;
            this.video_details = st_vid_info;
            return;
        }else{
            this.url_latest_vid = nd_latest_vid;
            this.video_details = nd_vid_info;
            return;
        }
    }

    // WIP ... or not cuz holodex is not that fast for when a stream ends
    // yt: stream is over
    // holodex: nah, it's still live
    // my pile of shit: let's try this again ... oh it failed ... but it's still live ... let's try this again
    async getLatestVidInfoV2(){
        let resp = await new Promise((resolve) => {
            let holo_api_url = "https://holodex.net/api/v2/videos?status=upcoming,live&type=stream&order=asc&mentioned_channel_id=" + this.channel_id;

            request({
                url:holo_api_url,
                headers: {
                    "X-APIKEY": "dear_api_key_crawler_could_you_please_dont"
                },
                timeout: this.timeout
            }, (err, response, body) => {
                if(err){
                    logger(`error in holodex (mentioned_channel_id): '${err}'`, this.channel_name,  "WARNING", this);
                    resolve([]);
                }
                try{
                    resolve(JSON.parse(body));
                }catch{
                    resolve([]);
                }
            });
        });

        resp = resp.sort((a, b) => {
            if (a.available_at < b.available_at) {
                return -1;
            }
        });

        try{
            let video_details_cache = {};
            let got_vid_details = false;
            let resp_cache;
            for(let i = 0; i < resp.length; i++){
                if(got_vid_details){
                    break;
                }

                if(this.high_prio && resp[i]["topic_id"] == "membersonly"){
                    resp_cache = resp[i];
                    got_vid_details = true;
                }else if(resp[i]["topic_id"] != "membersonly"){
                    resp_cache = resp[i];
                    got_vid_details = true;
                }
            }

            resp = resp_cache

            if(!resp || resp.lenght <= 0){
                let channel_past = await new Promise((resolve) => {
                    let holo_api_url = "https://holodex.net/api/v2/videos?status=past&type=stream&order=desc&limit=1&channel_id=" + this.channel_id;

                    request({
                        url:holo_api_url,
                        headers: {
                            "X-APIKEY": "dear_api_key_crawler_could_you_please_dont"
                        },
                        timeout: this.timeout
                    }, (err, response, body) => {
                        if(err){
                            logger(`error in holodex (channel_past): '${err}'`, this.channel_name,  "WARNING", this);
                            resolve([]);
                        }
                        try{
                            resolve(JSON.parse(body));
                        }catch{
                            resolve([]);
                        }
                    });
                });

                if(!channel_past || channel_past.lenght <= 0){
                    return false;
                }

                resp = channel_past[0];
            }

            resp["channel"]["id"];
            video_details_cache["ownerChannelName"] = this.channel_name.replace(/\\|\/|:|\*|\?|"|'|<|>|\|/g, "_").trim();
            video_details_cache["title"] = resp["title"].replace(/\\|\/|:|\*|\?|"|'|<|>|\|/g, "_").trim();
            video_details_cache["liveBroadcastDetails"] = [];
            video_details_cache["liveBroadcastDetails"]["isLiveNow"] = resp["status"] == "live" ? true : false;
            video_details_cache["liveBroadcastDetails"]["startTimestamp"] = resp["available_at"];

            if(resp["status"] == "live" || resp["status"] == "upcoming"){
                video_details_cache["liveBroadcastDetails"]["endTimestamp"] = false;
            }else {
                video_details_cache["liveBroadcastDetails"]["endTimestamp"] = true;
            }

            this.video_details = video_details_cache;
            this.url_latest_vid = "https://www.youtube.com/watch?v=" + resp["id"];

            this.checked_with_holodex = true;
            return true;
        }catch{
            return false;
        }
    }

    //creates the path for vods, depends on provided information (like channel name or prio)
    createPath(channel_name_, prio_){
        let root_path = __dirname + "/vods/";

        //ik recursion could solve this better, but me too smoll brain
        //1st run: creates the root folder (vods/),
        //2nd run: creates the sub folder (vods/high/ / vods/low/),
        //3rd run: creates sub, sub folder with channel name (vods/*/channel_name/)
        //4th run: creates the recorded folder for fixing streams after channel goes offline (vods/*/channel_name/recorded/)
        for(let i = 0; i <= 3; i++){
            switch (i){
                case 1:
                    root_path += prio_ ? "high/" : "low/";
                    break;
                case 2:
                    root_path += channel_name_;
                    this.vod_path = root_path;
                    root_path += "/";
                    break;
                case 3:
                    root_path += "recorded/"
                    break;
            }

            if(!fs.existsSync(root_path)){
                try{
                    fs.mkdirSync(root_path);
                    logger(`'${root_path}' dir was created`, this.channel_name,  "", this);
                }catch(e){
                    logger(`couldn't create dir '${root_path}' (${e})`, this.channel_name, "ERROR", this);
                }
            }else{
                logger(`'${root_path}' dir already exists`, this.channel_name,  "", this);
            }
        }
    }

    //checks if required file for downloading exists; file is called in a subprocees and is beeing monitored (ytdl-core crashes sometime, that what the monitoring is for)
    createDlFile(){
        if (fs.existsSync(downloader_file)) {
            return;
        }

        let content = `
            const ytdl = require('ytdl-core');
            const fs = require('fs');
            let args = process.argv.slice(2);
            function recordYTLS(url, title, cookie=''){
                ytdl(url, {
                    requestOptions:{
                        headers:{
                            cookie:cookie
                        }
                    }
                }).pipe(fs.createWriteStream(title + '.mp4'));
            }
            recordYTLS(args[0], args[1], args[2]);
        `;

        fs.writeFile(downloader_file, content, () => {});
    }

    //renaming to not overwrite already existing vods
    renameFile(title){
        let i = 1;
        let info = false;
        let new_title = title;

        while(fs.existsSync(this.vod_path + "/" + new_title + ".mp4") || fs.existsSync(this.vod_path + "/recorded/" + new_title + ".mp4")){
            if(!info){
                info = true;
                logger(`'${title}' already exists, renaming ...`, this.channel_name,  "", this);
            }

            new_title = title + " " + i;
            i++;
        }

        return new_title;
    }

    //spawn subprocess that is responsible for stream recording, appends listener to know, when proccess dies/finishes
    async subprocessSpawner(url, title, data){
        this.createDlFile();

        title = this.renameFile(title);

        logger(`started recording ${this.video_details["ownerChannelName"]}'s stream '${this.video_details["title"]}' (${this.vod_path + "/recorded/" + title})`, this.channel_name,  "", this);
        this.active_subprocss_count++;
        // this.subprocess = spawner.spawn("node", [downloader_file, url, this.vod_path + "/recorded/" + title, data]);
        // this.subprocess = spawner.spawn("python", ["-m", , url, "-o", "'" + this.vod_path + "/recorded/" + title + "'", data ? `--add-header '${data}'` : ""]);

        let command = ["-m", "yt_dlp", `${url}`,
            "-o", `'${this.vod_path}/recorded/${title}.mp4'`,
            // "-v",
            "--quiet",
            "--no-part",
            // "-f", "bestvideo[height=720]+bestaudio/best",
            "--fixup", "never",
            "-w",
            "-k",
            "--no-post-overwrites",
            "--no-live-from-start",
            "--extractor-args 'youtube:player_js_variant=tv'"
        ];

        if(this.high_prio){
            command.push("--cookies", "netscape_cookies.txt")
        }
        else{
            if(fs.existsSync("bot_netscape_cookies.txt") && fs.statSync("bot_netscape_cookies.txt").size > 0){
                command.push("--cookies", "bot_netscape_cookies.txt")
            }
        }

        this.subprocess = spawner.spawn("python3", command, { shell: true });

        this.subprocess.stdout.on('data', (data) => logger(`'${title}': '${data}'`, this.channel_name, "STDOUT"));
        this.subprocess.stderr.on('data', (data) => logger(`'${title}': '${data}'`, this.channel_name, "STDERR"));
        this.subprocess.on('error', (err) => logger(`Failed to start process (${title}): ${err}`, this.channel_name, "ONERR"));
        this.subprocess.on('close', (code) => logger(`Process (${title}) exited with code ${code}`, this.channel_name, "ONCLOSE"));

        this.subprocess.on('message', (message) => {
            logger(`recorder of '${title}' threw a message: '${message}'`, this.channel_name,  "", this);
        });

        // this.subprocess.on('data', (data) => {
        //     logger(`recorder of '${title}' threw data: '${data}'`, this.channel_name,  "", this);
        // });

        // this.subprocess.on('error', (err) => {
        //     logger(`recorder of '${title}' threw an error: '${err}'`, this.channel_name, "ERROR", this);
        //     this.active_subprocss_count--;
        //     this.subprocess = false;
        // });

        this.subprocess.on('close', (code, sig) => {
            if(code){
                logger(`recorder of '${title}' stopped with errors: '${code}': ${sig}`, this.channel_name, "ERROR", this);
            }else{
                logger(`recorder of '${title}' stopped: '${code}': ${sig}`, this.channel_name,  "", this);
            }

            // psTree(this.subprocess.pid, (err, children) => {
            //     if (err) {
            //       logger(`Failed to retrieve process tree: ${err}`, this.channel_name, "ERROR", this);
            //     } else {
            //       children.forEach((child) => {
            //           spawner.exec(`kill -9 ${child.PID}`, (err) => {
            //               if (err) {
            //                   logger(`Failed to kill process using kill command: ${err}`, this.channel_name, "ERROR", this);
            //               }
            //             });
            //       });
            //     }
            //     try{
            //         this.subprocess.kill();
            //     }catch{}
            // });

            this.active_subprocss_count--;
            this.subprocess = false;

            this.fixRecordedStreams();
        });

        //try{
        //    spawner.spawn("sudo", ["renice -11 " + this.subprocess.pid]);
        //}catch(e){
        //    logger("failed to change prio of " + title + " (" + e + ")")
        //}

        return title;
    }

    //just some garbage ignore
    async subprocessSpawner2(url, title, data){
        return spawner.spawn("youtube-dl", ["-o", this.vod_path + "/recorded/" + title, url, data]);
    }

    unixFormatCreator(time_stamp, unix_in_s=false){
        let a = unix_in_s ? new Date(time_stamp * 1000) : time_stamp;

        let hour = a.getUTCHours();
        let min = a.getMinutes();
        let sec = a.getSeconds();

        return (hour < 10 ? "0" + hour : hour) + ':' + (min < 10 ? "0" + min : min) + ':' + (sec < 10 ? "0" + sec : sec);
    }

    //creates required vod directory depending on channel url
    async firstRun(){
        let i = 0;

        while(true){
            if(this.flatline){
                return;
            }

            if(i>3){
                logger(`failed to get initial infos for '${this.channel_name || this.url_channel}'`, this.channel_name || "", "ERROR", this);
                this.sleep(600)
            }

            await this.getLatestVidInfo(this.url_channel);

            if(!this.channel_name || (!this.video_details && !this.channel_name)){
                await this.sleep(10);
                i++;
                continue;
            }

            break;
        }

        await this.createPath(this.channel_name, this.high_prio);
    }

    //all the logic for this object to work properly (at least i hope this works properly ...)
    async main(){
        await this.firstRun();

        while(true){
            if(this.flatline){
                logger(`killing ${this.channel_name || this.url_channel}`, this.channel_name || "", "INFO");

                await this.sleep(5);

                let c = 0;
                while(this.subprocess){
                    if(!info){
                        logger(`${this.channel_name || this.url_channel}: recorder still running... waiting`, this.channel_name || "", "INFO");
                    }

                    if(c>30){
                        logger(`${this.channel_name || this.url_channel}: ignoring recorder...`, this.channel_name || "", "INFO");
                        break;
                    }

                    try{
                        this.subprocess.kill("SIGINT");
                    }catch{}

                    c += 1;
                    await this.sleep(1);
                }

                if(c){
                    logger(`${this.channel_name || this.url_channel}: stopped recorder after ${c} retries`, this.channel_name || "", "INFO");
                }

                await this.sleep(5);

                c = 0;
                while(this.currently_correcting.length > 0){
                    if(!c){
                        logger(`${this.channel_name || this.url_channel}: corrector still running... waiting...`, this.channel_name || "", "INFO");
                    }
                    c += 1;

                    if(c>30){
                        logger(`${this.channel_name || this.url_channel}: ignoring corrector...`, this.channel_name || "", "INFO");
                        break;
                    }

                    await this.sleep(1);
                }

                logger(`'oh, im die, thank you forever' - ${this.channel_name || this.url_channel}`, this.channel_name || "", "INFO");
                return;
            }

            await this.sleep(this.sleep_time);

            //firstRun() also gets the vod/channel info, so no need to do it twice in row
            if(!this.first_run){
                await this.getLatestVidInfo(this.url_channel, (this.sleep_time < 20));
            }else{
                this.first_run = false;
            }

            if(!this.video_details["liveBroadcastDetails"]["isLiveNow"]){
                //vod check
                if(this.video_details["liveBroadcastDetails"]["startTimestamp"] && this.video_details["liveBroadcastDetails"]["endTimestamp"]){
                    this.sleep_time = 300;
                    logger(`'${this.video_details["title"]}' is ${this.channel_name}'s vod, sleeping for ${this.sleep_time}s`, this.channel_name,  "", this);
                    continue;
                }

                //schedule check
                if(this.video_details["liveBroadcastDetails"]["startTimestamp"] && !this.video_details["liveBroadcastDetails"]["isLiveNow"]){
                    let time_unix_now = Math.floor(new Date().getTime());
                    let time_unix_scheduled = Math.floor(new Date(this.video_details["liveBroadcastDetails"]["startTimestamp"]).getTime());
                    let time_delta = parseInt(time_unix_scheduled/1000 - time_unix_now/1000); //in seconds until start of scheduled stream

                    if(time_delta > 432000){ //5 days
                        this.sleep_time = 300;
                        logger(`'${this.video_details["title"]}' on ${this.channel_name}'s channel is scheduled for '${unix_to_hrts(time_unix_scheduled, false)}' (in ${time_delta}s) and simply has less value, sleeping for ${this.sleep_time}s`, this.channel_name,  "", this);
                        continue;
                    }else if(time_delta > 600){
                        this.sleep_time = 600;
                    }else if(time_delta < 600 && time_delta > 20){
                        this.sleep_time = time_delta-20;
                    }else{
                        this.sleep_time = 20;
                        logger(`${this.video_details["ownerChannelName"]}'s stream '${this.video_details["title"]}' should start soon, sleeping for ${this.sleep_time}s`, this.channel_name,  "", this)
                        continue;
                    }

                    logger(`${this.video_details["ownerChannelName"]}'s stream '${this.video_details["title"]}' is scheduled for '${unix_to_hrts(time_unix_scheduled, false)}' (in ${time_delta}s), sleeping for ${this.sleep_time}s`, this.channel_name,  "", this)
                    continue;
                }

                //startTimestamp is empty, if scheduled time is reached and stream is still offline
                if(!this.video_details["liveBroadcastDetails"]["startTimestamp"] && !this.video_details["liveBroadcastDetails"]["endTimestamp"]){
                    this.sleep_time = 20;
                    logger(`${this.video_details["ownerChannelName"]}'s stream '${this.video_details["title"]}' should start soon, sleeping for ${this.sleep_time}s`, this.channel_name,  "", this)
                    continue;
                }
            }else{
                //stream recording
                logger(`${this.video_details["ownerChannelName"]} is streaming '${this.video_details["title"]}'`, this.channel_name,  "", this)

                let started_recording = Math.floor(new Date().getTime()/1000);

                //don't ask .. title is being generated IN the function and can't be access from outside ... too lazy to rework
                let vod_title = await this.subprocessSpawner(this.url_latest_vid, this.video_details["title"], this.readCookie(cookie_path));
                let old_vod_size = [];
                let ec = 0;
                let le;

                while(!old_vod_size.length && !this.flatline){
                    try{
                        fs.readdirSync(`${this.vod_path}/recorded/`).forEach(f=>{
                            old_vod_size.push(fs.statSync(`${this.vod_path}/recorded/${f}`).size);
                        });
                        break
                    }catch(e){
                        ec++;
                        le = e;
                    }

                    if(ec > 60){
                        logger(`cannot get size of '${this.vod_path}/recorded/${vod_title}.mp4': '${le}'`, this.channel_name, "ERROR", this);

                        try{
                            this.subprocess.kill('SIGINT');
                        }catch{}
                        finally{
                            this.subprocess = false;
                        }

                        break;
                    }

                    await this.sleep(1);
                }

                //corrector can delete the current vod and crash the application (null.size?), could check everywhere if it exists but no, too lazy
                try{
                    while(this.subprocess && !this.flatline){
                        await this.sleep(10);
                        ec = 0;

                        let ok = false;
                        while(!ok && !this.flatline){
                            let new_vod_size = [];
                            fs.readdirSync(`${this.vod_path}/recorded/`).forEach(f=>{
                                new_vod_size.push(fs.statSync(`${this.vod_path}/recorded/${f}`).size);
                            });

                            if(new_vod_size.lenght != old_vod_size.lenght){
                                old_vod_size = new_vod_size;
                                break;
                            }

                            for(let i = 0; i < old_vod_size.length; i++){
                                if(new_vod_size[i] != old_vod_size[i]){
                                    ok = true
                                    break;
                                }
                            }

                            ec++;
                            if(ec > 20 || this.flatline){
                                if(ec > 20){
                                    logger(`no size change for '${vod_title}' detected, stopping recorder ...`, this.channel_name,  "", this);
                                }

                                try{
                                    this.subprocess.kill('SIGINT');
                                }catch{}
                                finally{
                                    this.subprocess = false;
                                }

                                break;
                            }

                            await this.sleep(1);
                            old_vod_size = new_vod_size;
                        }
                    }
                }catch(e){
                    logger(`'${vod_title}' probably doesn't exist anymore (${e})`, this.channel_name,  "", this);
                }

                logger(`${this.video_details["ownerChannelName"]}'s stream '${this.video_details["title"]}' ended (duration: ${this.unixFormatCreator(Math.floor(new Date().getTime()/1000)-started_recording, true)})`, this.channel_name,  "", this);

                //just to be sure
                try{
                    this.subprocess.kill('SIGINT');
                }catch(e){
                }
                finally{
                    this.subprocess = false;
                }

                //for corrector to have some time to initialize and being "to late" to register the continuation of stream
                await this.sleep(5);

                //check if stream continues later on, for 15 min (prevents 300s sleep scycle; tolerance for fe: short internet outage/youtube beeing youtube/streamer disconnected)
                for(let i = 0; i < 45; i++){
                    if(this.flatline){
                        break;
                    }

                    await this.getLatestVidInfo(this.url_channel, true);

                    if(this.video_details["liveBroadcastDetails"]["isLiveNow"]){
                        this.sleep_time = 1;
                        logger(`${this.video_details["ownerChannelName"]}'s stream '${this.video_details["title"]}' continues ...`, this.channel_name,  "", this);
                        this.first_run = true;
                        break;
                    }

                    await this.sleep(20);
                }
            }
        }

        try{
            this.subprocess.kill(-this.subprocess.pid);
        }catch{}
    }
}

async function sleep(t) { //t in sec
    await new Promise(resolve => setTimeout(resolve, t*1000));
}

function unix_to_hrts(t=0, sms=true){
    let time_stamp = t ? new Date(t) : new Date();

    //format; yyyy.mm.dd hh:mm:ss.sss
    let ms = time_stamp.getMilliseconds() < 100 ? ("0" + (time_stamp.getMilliseconds() < 10 ? ("0" + time_stamp.getMilliseconds()) : time_stamp.getMilliseconds())) : time_stamp.getMilliseconds();
    let sec = time_stamp.getSeconds() < 10 ? ("0" + time_stamp.getSeconds()) : time_stamp.getSeconds();
    let min = time_stamp.getMinutes() < 10 ? ("0" + time_stamp.getMinutes()) : time_stamp.getMinutes();
    let hour = time_stamp.getHours() < 10 ? ("0" + time_stamp.getHours()) : time_stamp.getHours();
    let day = time_stamp.getDate() < 10 ? ("0" + time_stamp.getDate()) : time_stamp.getDate();
    let month = (time_stamp.getMonth()+1) < 10 ? ("0" + (time_stamp.getMonth()+1)) : (time_stamp.getMonth()+1);
    let year = time_stamp.getFullYear();

    if(sms){
        return `${year}.${month}.${day} ${hour}:${min}:${sec}.${ms}`;
    }

    return `${year}.${month}.${day} ${hour}:${min}:${sec}`;
}

//its a logger ... what u expect ... appends new line to file
//format: <timestamp> <some usefull/-less info>
function logger(msg, log_name="", type="", ytc_object_ref=false) {
    if(!fs.existsSync(debug_log_path)){
        try{
            fs.mkdirSync(debug_log_path);
            console.log(`'${debug_log_path}' was created`);
        }catch(e){
            console.log(`couldn't create log file '${debug_log_path}' (${e})`);
            process.exit();
        }
    }

    let time_stamp = unix_to_hrts();

    if(ytc_object_ref && ytc_object_ref.log_messages){
        if(type){
            if(!ytc_object_ref.log_messages[type] || !Array.isArray(ytc_object_ref.log_messages[type])){
                ytc_object_ref.log_messages[type] = [];
            }

            ytc_object_ref.log_messages[type].unshift(`${time_stamp}: ${msg}`);
            ytc_object_ref.log_messages[type] = ytc_object_ref.log_messages[type].slice(0, ytc_object_ref.log_limit);
        }else{
            if(!ytc_object_ref.log_messages["DEBUG"] || !Array.isArray(ytc_object_ref.log_messages["DEBUG"])){
                ytc_object_ref.log_messages["DEBUG"] = [];
            }

            ytc_object_ref.log_messages["DEBUG"].unshift(`${time_stamp}: ${msg}`);
            ytc_object_ref.log_messages["DEBUG"] = ytc_object_ref.log_messages["DEBUG"].slice(0, ytc_object_ref.log_limit);
        }
    }

    msg = type ? `${type}: ${msg}`: msg;

    if(!log_name || log_name.includes("//")){
        msg = log_name.includes("//") ? `${msg} '${log_name}'` : msg;
        log_name = "debug";
    }

    if(verbose){
        console.log(`--logger-- ${time_stamp}: ${msg}`);
    }

    try{
        fs.appendFileSync(debug_log_path + "/" + log_name + ".log", `${time_stamp}: ${msg}\n`, function (err){});
    }catch(e){
        console.log(`couldn't update log '${debug_log_path}/${log_name}.log' (${e})`);
    }
    try{
        fs.appendFileSync(debug_log_path + "/" + "debug_timeline.log", `${time_stamp}: ${msg}\n`, function (err){}); //easier timing overview
    }catch(e){
        console.log(`couldn't update log '${debug_log_path}/debug_timeline.log' (${e})`);
    }

    if(type && log_name != "debug"){
        try{
            fs.appendFileSync(debug_log_path + "/" + "debug.log", `${time_stamp}: ${type} IN '${log_name || "idk"}': '${msg}'\n`, function (err){});
        }catch(e){
            console.log(`couldn't update log '${debug_log_path}/debug.log' (${e})`);
        }
    }
}

//returns all file paths from dir path (subfolder included)
function getAllFiles(dirPath, arrayOfFiles) {
    try{
        files = fs.readdirSync(dirPath);
    }catch(e){
        logger(`couldn't get all files (${e})`, "", "ERROR");
        return [];
    }

    arrayOfFiles = arrayOfFiles || [];

    files.forEach(function(file) {
        if (fs.statSync(dirPath + "/" + file).isDirectory()) {
            try{
                arrayOfFiles = getAllFiles(dirPath + "/" + file, arrayOfFiles);
            }catch(e){
                logger(`recursion failure in getAllFiles (${e})`, "", "ERROR");
            }
        } else {
            let cfp = path.join(__dirname, dirPath, "/", file);
            arrayOfFiles.push({
                "file_path": cfp,
                "creation_time": Math.floor(new Date(fs.statSync(cfp)["atimeMs"]).getTime()/1000)
            });
        }
    })

    return arrayOfFiles;
}

function getAvailableDiskSpace(){
    return new Promise(resolve => {
        let child;
        let m = 1; //multiplier for size, normalize to bytes
        if(process.platform == "linux"){
            //size in kb
            child = spawner.spawn("df", ["--output=avail", __dirname]);
            m = 1000
        }else if(process.platform == "win32"){
            //size in bytes
            child = spawner.spawn("wmic", ["logicaldisk", "where", `DeviceId = '${__dirname.split("\\")[0]}'`, "get", "freespace"]);
        }else{
            logger(`can't get free space on current drive, the current platform (${process.platform}) is not supported`, "INFO");
            resolve(false);
        }

        child.stdout.setEncoding('utf8');
        child.stdout.on('data', function(data) {
            resolve(data.split("\n")[1]*m);
        });

        child.stderr.setEncoding('utf8');
        child.stderr.on('data', function(data) {
            logger(`failed to get available disc space: '${data}'`);
            resolve(false);
        });
    });

}

//removes old vods, lifespan based on prio
async function vodManager(){
    while(true){
        // this stoopido pile of garbage nuked every vod after a restart
        // i could use a proper database but cba atp
        // surely that's the fix, right?
        await sleep(120);

        let show_space_warning = true;

        while(true){
            let available_disk_space = await getAvailableDiskSpace();

            if(typeof available_disk_space == "boolean"){
                break;
            }

            if(available_disk_space > ((10e9)*1)){ //~10gb
                break;
            }

            if(show_space_warning){
                logger(`disk space warning: ${available_disk_space} left !`);
                show_space_warning = false;
            }

            let list = getAllFiles("vods");

            if(!list.length){
                break;
            }

            let oldest_file = {};
            for(let i = 0; i < list.length; i++){
                if(
                        (
                            !Object.keys(oldest_file).length ||
                            oldest_file.creation_time > list[i].creation_time
                        ) &&
                        list[i].file_path.includes("/low/")
                    )
                {
                    oldest_file = list[i];
                }
            }

            if(Object.keys(oldest_file).length && oldest_file){
                logger(`deleting vod: '${oldest_file.file_path}'`);
                try{
                    fs.unlinkSync(oldest_file.file_path);
                }catch(e){
                    logger(`can't delete vod: '${oldest_file.file_path}' (${e})`);
                }
            }else{
                break;
            }
        }

        let list = getAllFiles("vods");
        let time_now = Math.floor(new Date().getTime()/1000);

        //checking creation date of every vod in "vods/" and removing, if older than, based on prio, <age>
        for(let i in list){
            if(!list[i].file_path.includes(".mp4")){
                continue;
            }

            //search in provided path for low/high dir, not elegant, because stuff like "high/some_stuff/vods/low/not_so_funni_vtuber" will be missunderstood
            if(list[i].file_path.includes("/high/")){
                if(time_now-list[i].creation_time > 6*2629800){ //months in sec
                    logger(`deleting vod (hp): '${list[i].file_path}'`);
                    try{
                        fs.unlinkSync(list[i].file_path);
                    }catch(e){
                        logger(`can't delete vod (hp): '${list[i].file_path}' (${e})`);
                    }
                }
            }else if(list[i].file_path.includes("/low/")){
                if(time_now-list[i].creation_time > 3*2629800){ //month in sec
                    logger(`deleting vod (lp): '${list[i].file_path}'`);
                    try{
                        fs.unlinkSync(list[i].file_path);
                    }catch(e){
                        logger(`can't delete vod (lp): '${list[i].file_path}' (${e})`);
                    }
                }
            }
        }
    }
}

//removes old logs
async function logManager(){
    while(true){
        await sleep(3600); //1h

        let time_now_unix_sec = Math.floor(new Date().getTime()/1000);
        let dir = "logs";

        fs.readdir(dir, (err, files) => {
            let to_delete = [];

            if (err) {
                logger(`couldn't get all files in '${debug_log_path}' (err: ${err})`, "", "ERROR");
                process.exit();
            }

            files.forEach(file => {
                let btms;
                let log_path = dir+"/"+file;

                try{
                    btms = fs.statSync(log_path).creation_time;
                }catch{
                    return;
                }

                if((log_path).search(/.old/g) !== -1 && (time_now_unix_sec - btms/1000 > 3600*48)){ //2days
                    to_delete.push(log_path);
                }else if((log_path).search(/.old/g) === -1 && fs.statSync(log_path).size/1024 > 1000){ //1000kb
                    logger(`renaming log '${dir}/${file}'`);

                    fs.renameSync(log_path, log_path + ".old", function(err) {
                        if(err){
                            logger(`couldn't rename '${dir}/${file}' (err: ${err})`, "", "ERROR")
                        };
                    });
                }
            });

            if(to_delete.length > 0){
                logger(`removing old logs: '${to_delete}'`);
                for(let i in to_delete){
                    try{
                        fs.unlinkSync(to_delete[i]);
                    }catch(e){
                        logger(`can't remove log: '${to_delete[i]}' (${e})`);
                    }
                }
            }
        });
    }
}

//returns dict {"https[...]":false} (or true for highprio)
function GetChannels(){
    let stuff = {};

    try{
        let file_content = fs.readFileSync(channel_list_file, 'utf8');

        if(!file_content){
            logger(`${channel_list_file} is empty`, "", "WARNING");
            process.exit();
        }

        let cache = file_content.split("\n");

        for(let i in cache){
            cache[i] = cache[i].replace(/(\r)/g, '');

            // filter out comments and invalid links
            if(cache[i].search(/\/\//g) == 0 ||
                cache[i].search(/(?:https|http)\:\/\/(?:[\w]+\.)?youtube\.com\/(?:c\/|channel\/|user\/|@)?([a-zA-Z0-9\-_]{1,})/g) == -1
            ){
                cache[i] = "";
            }
        }

        cache = cache.filter(e => e);

        for(let i in cache){
            try{
                if(cache[i].split(" ")[1].includes("!")){
                    stuff[cache[i].split(" ")[0]] = true;
                }else{
                    stuff[cache[i].split(" ")[0]] = false;
                }
            }catch{
                stuff[cache[i].split(" ")[0]] = false;
            }
        }

    }catch(e){
        logger(`can't read channel list file '${channel_list_file}' (${e})`);

        try{
            fs.writeFileSync(channel_list_file, "");
            logger(`${channel_list_file} was created, please add channel links and try again`);
        }catch(e){
            logger(`can't create channel list file '${channel_list_file}' (${e})`, "", "ERROR");
        }
        process.exit();
    }

    if(stuff.length < 1){
        logger(`${channel_list_file} doesn't contain valid urls`, "", "WARNING");
        process.exit();
    }

    return stuff;
}

let object_array = {};
//manages objects based on entries in channel_list_file in realtime
async function objectManager(){
    while(true){
        let channel_list = GetChannels();

        //creates new ytc object based on entries in channel_list_file
        for(let i in channel_list){
            if(!(i in object_array)){
                object_array[i] = new YTC(i, channel_list[i]);
                logger(`created '${i}'`);
                await sleep(Math.floor(Math.random() * 20 + 10)); //some pause, so that youtube wont see this as a dos
            }
        }

        //remove objects, which prio was changed in channel_list_file
        for(let i in channel_list){
            if(object_array[i].high_prio !== channel_list[i]){
                logger(`prio changed for '${i}' to '${channel_list[i] ? "high" : "low"}'`);
                object_array[i].flatline = true;
                delete object_array[i];
            }
        }

        //deletes object, if its channel link has been removed from channel_list_file
        for(let i in object_array){
            if(!(i in channel_list)){
                logger(`deleted '${i}'`);
                object_array[i].flatline = true;
                delete object_array[i];
            }
        }

        await new Promise(resolve => setTimeout(resolve, 5000));
    }
}

function api(){
    var app = express();
    const cors = require('cors');
    app.use(cors());
    app.use(express.static("public"));

    app.get('/api/data', (req, res) => {
        let cache = object_array;
        cache = JSON.stringify(cache);
        cache = JSON.parse(cache);
        cache["cookie_status"] = cookie_status;

        res.setHeader('Content-Type', 'application/json');
        return res.send(JSON.stringify(cache));
    });

    app.get('/api/log', (req, res) => {
        let resp = {};

        req.query.logs.split(",").forEach(log => {
            try{
                resp[log] = fs.readFileSync(`logs/${log.replace(/\/|\.\./g, '')}`, 'utf8');
            }catch{}
        });

        return res.send(JSON.stringify(resp));
    });

    app.get('/', (req, res) => {
        res.sendFile(path.join(__dirname, '/index.html'));
    });

    app.listen("3001", () => {});
}

let cookie_status = "";
async function getCookieStatus(){
    while(!object_array && !object_array.length){
        await new Promise(resolve => setTimeout(resolve, 5000));
    }

    while(true){
        let curr_cookie = "";
        let curr_cookie_from_file = "";
        let has_high_prio = false;
        let err = false;

        try{
            Object.keys(object_array).forEach((ok) => {
                if(object_array[ok].high_prio){
                    curr_cookie_from_file = object_array[ok].readCookie("cookie.txt");
                    curr_cookie = curr_cookie_from_file;
                    has_high_prio = true;
                    throw "cs";
                }
            });
        }catch(e){
            if(e != "cs"){
                logger(`cookie check threw error while reading cookie (${e})`);
                err = true;
            }
        }

        if(!err && has_high_prio){
            // irys member vod
            // and no, i won't move this into an env/config
            // one day ... maybe
            let url = "https://youtu.be/_sK-eyy-lkI";
            let data = {requestOptions:{headers:{cookie: curr_cookie}}};

            if(has_high_prio){
                try{
                    let cache = await ytdl.getBasicInfo(url, data);
                    cookie_status = cache["player_response"]["playabilityStatus"]["status"];
                }catch(e){
                    logger(`cookie check threw error while checking vod (${e})`);
                }
            }else{
                cookie_status = "OK";
            }
        }

        if(curr_cookie_from_file && cookie_status != "OK"){
            fs.writeFileSync("cookie.txt", "");
            logger(`cookie expired, oopie`);
        }

        await new Promise(resolve => setTimeout(resolve, 600000));
    }
}

(async () => {
    logManager();
    vodManager();
    objectManager();
    api();
    getCookieStatus();
})();